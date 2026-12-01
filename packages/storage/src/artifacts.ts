import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { RuntimeError, validateArtifactRef } from '@saturn-universe/core';
import type { ArtifactRef, ArtifactStore } from '@saturn-universe/core';

const artifactKeys = ['artifactId', 'sha256', 'mediaType', 'byteLength'] as const;
const directoryRenameRetryMs = [25, 50, 100, 200] as const;

export const artifactObjectsDirectory = 'sha256';

export async function claimArtifactDirectory(
  destination: string,
  operation: 'backup' | 'restore',
): Promise<void> {
  try {
    await mkdir(destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST' || existsSync(destination))
      throw new RuntimeError('DESTINATION_EXISTS', `${operation} destination exists`);
    throw error;
  }
}

export async function publishArtifactDirectory(source: string, destination: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(source, destination);
      return;
    } catch (error) {
      const wait = directoryRenameRetryMs[attempt];
      // Windows can reject a directory move briefly while a file inside it is still open.
      if (
        process.platform !== 'win32' ||
        (error as NodeJS.ErrnoException)?.code !== 'EPERM' ||
        wait === undefined ||
        existsSync(destination)
      ) {
        throw error;
      }
      await delay(wait);
      if (existsSync(destination)) throw error;
    }
  }
}

export class LocalArtifactStore implements ArtifactStore {
  readonly root: string;
  readonly objectsRoot: string;

  constructor(root: string) {
    this.root = path.resolve(root);
    this.objectsRoot = path.join(this.root, artifactObjectsDirectory);
  }

  async put(content: Uint8Array, mediaType: string): Promise<ArtifactRef> {
    if (!(content instanceof Uint8Array))
      throw new RuntimeError('ARTIFACT_INPUT_INVALID', 'artifact content must be Uint8Array');
    if (!Number.isSafeInteger(content.byteLength) || content.byteLength < 0)
      throw new RuntimeError('ARTIFACT_INPUT_INVALID', 'artifact byteLength is invalid');
    if (
      typeof mediaType !== 'string' ||
      mediaType.length === 0 ||
      mediaType.length > 200 ||
      /\s/.test(mediaType)
    )
      throw new RuntimeError('ARTIFACT_INPUT_INVALID', 'artifact mediaType is invalid');
    const bytes = new Uint8Array(content);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const ref = validateArtifactRef({
      artifactId: `sha256:${sha256}`,
      sha256,
      mediaType,
      byteLength: bytes.byteLength,
    });
    const target = this.pathFor(ref);
    await mkdir(this.objectsRoot, { recursive: true });
    try {
      await this.read(ref);
      return ref;
    } catch (error) {
      if (!(error instanceof RuntimeError) || error.code !== 'ARTIFACT_NOT_FOUND') throw error;
    }
    const temporary = path.join(this.objectsRoot, `.tmp-${randomUUID()}`);
    let ownsTemporary = false;
    try {
      const file = await open(temporary, 'wx');
      ownsTemporary = true;
      await file.writeFile(bytes).finally(() => file.close());
      try {
        await rename(temporary, target);
        ownsTemporary = false;
      } catch (error) {
        if (!isAlreadyExists(error)) throw error;
        await this.read(ref);
      }
      return ref;
    } catch (error) {
      if (error instanceof RuntimeError) throw error;
      throw new RuntimeError(
        'ARTIFACT_WRITE_FAILED',
        error instanceof Error ? error.message : 'artifact write failed',
      );
    } finally {
      if (ownsTemporary) await unlink(temporary).catch(() => undefined);
    }
  }

  async read(value: ArtifactRef): Promise<Uint8Array> {
    const ref = validateArtifactRef(value);
    let bytes: Buffer;
    try {
      bytes = await readFile(this.pathFor(ref));
    } catch (error) {
      if (isMissing(error)) throw new RuntimeError('ARTIFACT_NOT_FOUND', 'artifact object is missing');
      throw new RuntimeError(
        'ARTIFACT_READ_FAILED',
        error instanceof Error ? error.message : 'artifact read failed',
      );
    }
    if (bytes.byteLength !== ref.byteLength)
      throw new RuntimeError('ARTIFACT_CORRUPT', 'artifact byteLength mismatch');
    if (createHash('sha256').update(bytes).digest('hex') !== ref.sha256)
      throw new RuntimeError('ARTIFACT_CORRUPT', 'artifact sha256 mismatch');
    return new Uint8Array(bytes);
  }

  pathFor(value: ArtifactRef): string {
    const ref = validateArtifactRef(value);
    return path.join(this.objectsRoot, ref.sha256);
  }
}

export function createArtifactStore(root: string): LocalArtifactStore {
  return new LocalArtifactStore(root);
}

export function collectArtifactRefs(value: unknown): readonly ArtifactRef[] {
  const refs = new Map<string, ArtifactRef>();
  const visit = (current: unknown): void => {
    if (!current || typeof current !== 'object') return;
    if (artifactKeys.every((key) => Object.prototype.hasOwnProperty.call(current, key))) {
      const ref = validateArtifactRef(current);
      refs.set(artifactRefKey(ref), ref);
      return;
    }
    for (const child of Object.values(current)) visit(child);
  };
  visit(value);
  return [...refs.values()].sort((a, b) => artifactRefKey(a).localeCompare(artifactRefKey(b)));
}

export function artifactRefKey(ref: ArtifactRef): string {
  return JSON.stringify([ref.artifactId, ref.sha256, ref.mediaType, ref.byteLength]);
}

export const artifactBundleDirectory = 'artifacts';

export function artifactBundlePath(ref: ArtifactRef): string {
  const checked = validateArtifactRef(ref);
  return path.posix.join(artifactBundleDirectory, artifactObjectsDirectory, checked.sha256);
}

function isMissing(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT');
}

function isAlreadyExists(error: unknown): boolean {
  return Boolean(
    error && typeof error === 'object' && 'code' in error && ['EEXIST', 'EPERM'].includes(String(error.code)),
  );
}
