import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isEventPosition, RuntimeError, validateArtifactRef } from '@saturn-universe/core';
import type { ArtifactRef, EventPosition } from '@saturn-universe/core';
import { artifactBundlePath, artifactRefKey } from './artifacts.js';

const currentBackupManifestVersion = 3;
const completionMarkerVersion = 1;
const sha256Pattern = /^[a-f0-9]{64}$/;

export async function hashBackupDatabase(filename: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

export function backupPaths(databasePath: string) {
  return {
    manifestPath: databasePath + '.manifest.json',
    markerPath: databasePath + '.complete',
    bundlePath: databasePath + '.artifacts',
  };
}

function completionMarker(bytes: Uint8Array) {
  return {
    version: completionMarkerVersion,
    manifestSha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

export async function writeBackupManifest(
  manifestPath: string,
  markerPath: string,
  { through, eventCount, integrity, stateDigest, databaseSha256, artifacts }: BackupManifestInput,
): Promise<void> {
  const manifest = {
    version: currentBackupManifestVersion,
    through,
    eventCount,
    integrity,
    stateDigest,
    databaseSha256,
    artifactCoverage: coverageForArtifacts(artifacts),
    artifacts: artifacts.map((ref) => ({ ...ref, path: artifactBundlePath(ref) })),
    externalEffectsRestored: false,
  };
  const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  await writeFile(manifestPath, bytes, { flag: 'wx' });
  await writeFile(markerPath, JSON.stringify(completionMarker(bytes)) + '\n', {
    encoding: 'utf8',
    flag: 'wx',
  });
}

export async function readBackupManifest(databasePath: string) {
  const { manifestPath, markerPath, bundlePath } = backupPaths(databasePath);
  const manifestBytes = await readFile(manifestPath).catch(() => {
    throw new RuntimeError('INVALID_BACKUP', 'backup manifest is unreadable');
  });
  const { declaredCoverage, entries, ...metadata } = decodeManifest(manifestBytes);
  await verifyCompletionMarker(markerPath, manifestBytes);

  const artifacts = parseManifestArtifacts(entries);
  const artifactCoverage = coverageForArtifacts(artifacts);
  if (declaredCoverage !== artifactCoverage) {
    if (declaredCoverage === 'complete')
      throw new RuntimeError('INVALID_BACKUP', 'complete artifact backup has no artifact entries');
    if (declaredCoverage === 'no_artifacts_referenced')
      throw new RuntimeError('INVALID_BACKUP', 'artifact manifest coverage is inconsistent');
    throw new RuntimeError('INVALID_BACKUP', 'unsupported artifact coverage');
  }

  const manifest: BackupManifest = { ...metadata, artifactCoverage, artifacts };
  return { manifest, bundlePath };
}

function coverageForArtifacts(artifacts: readonly ArtifactRef[]): BackupManifest['artifactCoverage'] {
  return artifacts.length ? 'complete' : 'no_artifacts_referenced';
}

async function verifyCompletionMarker(filename: string, manifestBytes: Uint8Array): Promise<void> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(filename, 'utf8'));
  } catch {
    throw new RuntimeError('INVALID_BACKUP', 'backup completion marker is unreadable');
  }
  if (
    !value ||
    typeof value !== 'object' ||
    (value as Record<string, unknown>).version !== completionMarkerVersion ||
    (value as Record<string, unknown>).manifestSha256 !== completionMarker(manifestBytes).manifestSha256
  )
    throw new RuntimeError('INVALID_BACKUP', 'backup completion marker does not match manifest');
}

function decodeManifest(bytes: Buffer) {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new RuntimeError('INVALID_BACKUP', 'backup manifest is unreadable');
  }
  if (!value || typeof value !== 'object')
    throw new RuntimeError('INVALID_BACKUP', 'backup manifest is not an object');
  const {
    version,
    through,
    eventCount,
    databaseSha256,
    stateDigest,
    externalEffectsRestored,
    artifactCoverage: declaredCoverage,
    artifacts: entries,
  } = value as Record<string, unknown>;
  if (version !== currentBackupManifestVersion)
    throw new RuntimeError('INVALID_BACKUP', 'unsupported backup manifest version');
  if (
    !isEventPosition(through) ||
    typeof eventCount !== 'number' ||
    !Number.isSafeInteger(eventCount) ||
    eventCount < 0 ||
    typeof databaseSha256 !== 'string' ||
    !sha256Pattern.test(databaseSha256) ||
    externalEffectsRestored !== false ||
    typeof declaredCoverage !== 'string'
  )
    throw new RuntimeError('INVALID_BACKUP', 'backup manifest schema mismatch');
  if (typeof stateDigest !== 'string' || !sha256Pattern.test(stateDigest))
    throw new RuntimeError('INVALID_BACKUP', 'backup state digest is missing or invalid');
  return {
    through,
    eventCount,
    databaseSha256,
    stateDigest,
    declaredCoverage,
    entries,
  };
}

function parseManifestArtifacts(values: unknown): readonly BackupArtifactEntry[] {
  if (!Array.isArray(values))
    throw new RuntimeError('INVALID_BACKUP', 'backup manifest artifact list is missing');
  const entries = values.map((value: unknown) => {
    if (!value || typeof value !== 'object')
      throw new RuntimeError('INVALID_BACKUP', 'invalid artifact manifest entry');
    const entry = value as Record<string, unknown>;
    const ref = validateArtifactRef(entry);
    if (
      typeof entry.path !== 'string' ||
      path.posix.isAbsolute(entry.path) ||
      entry.path.includes('\\') ||
      entry.path.split('/').some((part) => part === '..' || part === '')
    )
      throw new RuntimeError('INVALID_BACKUP', 'invalid artifact manifest path');
    if (entry.path !== artifactBundlePath(ref))
      throw new RuntimeError('INVALID_BACKUP', 'artifact path does not match its content address');
    return { ...ref, path: entry.path };
  });
  const keys = new Set(entries.map((entry) => artifactRefKey(entry)));
  if (keys.size !== entries.length)
    throw new RuntimeError('INVALID_BACKUP', 'duplicate artifact manifest entry');
  return entries;
}

interface BackupArtifactEntry extends ArtifactRef {
  readonly path: string;
}
export interface BackupManifest {
  readonly through: EventPosition;
  readonly eventCount: number;
  readonly stateDigest: string;
  readonly databaseSha256: string;
  readonly artifactCoverage: 'complete' | 'no_artifacts_referenced';
  readonly artifacts: readonly BackupArtifactEntry[];
}

export interface BackupManifestInput
  extends Pick<BackupManifest, 'through' | 'eventCount' | 'databaseSha256' | 'stateDigest'> {
  readonly artifacts: readonly ArtifactRef[];
  readonly integrity: {
    readonly sqliteVersion: string;
    readonly quickCheck: string;
    readonly compileOptions: readonly unknown[];
  };
}
