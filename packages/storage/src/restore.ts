import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { RuntimeError } from '@saturn-universe/core';
import { openSqliteWorkerStore, type SqliteWorkerStore } from './store.js';
import {
  artifactObjectsDirectory,
  artifactRefKey,
  claimArtifactDirectory,
  publishArtifactDirectory,
} from './artifacts.js';
import { hashBackupDatabase, readBackupManifest, type BackupManifest } from './backup-manifest.js';
import { assertRestoreDestinationAvailable, publishRestoredDatabase } from './restore-publication.js';

export async function restoreSqliteBackup(options: {
  source: string;
  destination: string;
  instanceId: string;
  artifactRoot?: string;
}): Promise<{ through: string; eventCount: number; artifactCoverage: string }> {
  const { manifest, bundlePath } = await readBackupManifest(options.source);
  const { through, artifacts } = manifest;

  const destination = path.resolve(options.destination);
  const destinationArtifactRoot = path.resolve(
    options.artifactRoot ?? path.join(path.dirname(destination), 'artifacts'),
  );
  if (destinationArtifactRoot.startsWith(destination + path.sep))
    throw new RuntimeError('INVALID_COMMAND', 'artifact root cannot be inside the database path');
  if (destination === destinationArtifactRoot)
    throw new RuntimeError('DESTINATION_EXISTS', 'restore destination exists');
  assertRestoreDestinationAvailable(destination, destinationArtifactRoot);
  await mkdir(path.dirname(destination), { recursive: true });
  await mkdir(path.dirname(destinationArtifactRoot), { recursive: true });
  const stage = await mkdtemp(path.join(path.dirname(destination), '.saturn-restore-'));
  const stagedDatabase = path.join(stage, 'runtime.sqlite');
  let artifactStage: string | undefined;
  let publishedArtifacts = false;
  try {
    artifactStage = await mkdtemp(
      path.join(path.dirname(destinationArtifactRoot), '.saturn-restore-artifacts-'),
    );
    const stagedArtifactRoot = path.join(artifactStage, 'artifacts');
    await copyFile(options.source, stagedDatabase);
    await mkdir(stagedArtifactRoot, { recursive: true });
    const copied = new Set<string>();
    for (const entry of artifacts) {
      if (copied.has(entry.sha256)) continue;
      const source = path.join(bundlePath, entry.path.replaceAll('/', path.sep));
      const target = path.join(stagedArtifactRoot, artifactObjectsDirectory, entry.sha256);
      await mkdir(path.dirname(target), { recursive: true });
      await copyFile(source, target).catch((error) => {
        if (error.code === 'ENOENT')
          throw new RuntimeError('ARTIFACT_NOT_FOUND', 'backup artifact object is missing');
        throw error;
      });
      copied.add(entry.sha256);
    }
    if (manifest.databaseSha256 !== (await hashBackupDatabase(stagedDatabase)))
      throw new RuntimeError('INVALID_BACKUP', 'backup database digest mismatch');

    const store = await openSqliteWorkerStore({
      filename: stagedDatabase,
      instanceId: options.instanceId,
      artifactRoot: stagedArtifactRoot,
    });
    try {
      await verifyRestoredState(store, manifest);
    } finally {
      await store.close();
    }

    assertRestoreDestinationAvailable(destination, destinationArtifactRoot);
    await claimArtifactDirectory(destinationArtifactRoot, 'restore');
    publishedArtifacts = true;
    if (artifacts.length) {
      await publishArtifactDirectory(
        path.join(stagedArtifactRoot, artifactObjectsDirectory),
        path.join(destinationArtifactRoot, artifactObjectsDirectory),
      );
    }
    // Publishing the database last is the restore commit point; all validation ran in staging.
    await publishRestoredDatabase(stagedDatabase, destination);
    return { through, eventCount: manifest.eventCount, artifactCoverage: manifest.artifactCoverage };
  } catch (error) {
    if (publishedArtifacts) await rm(destinationArtifactRoot, { recursive: true, force: true });
    throw error;
  } finally {
    if (artifactStage) await rm(artifactStage, { recursive: true, force: true });
    await rm(stage, { recursive: true, force: true });
  }
}

async function verifyRestoredState(store: SqliteWorkerStore, manifest: BackupManifest): Promise<void> {
  const { through, artifacts } = manifest;
  if ((await store.head()) !== through) throw new RuntimeError('INVALID_BACKUP', 'backup head mismatch');
  const { eventCount, refs } = await store.backupCoverage(through);
  if (eventCount !== manifest.eventCount)
    throw new RuntimeError('INVALID_BACKUP', 'backup event count mismatch');
  if (refs.size !== artifacts.length || artifacts.some((entry) => !refs.has(artifactRefKey(entry))))
    throw new RuntimeError('INVALID_BACKUP', 'manifest artifact coverage does not match EventLog references');
  for (const ref of refs.values()) await store.artifactStore.read(ref);
  const integrity = await store.verify();
  if (integrity.quickCheck !== 'ok')
    throw new RuntimeError('CORRUPT_DATABASE', 'restored database quick_check failed');
  const rebuilt = await store.rebuild();
  if (rebuilt.through !== through) throw new RuntimeError('INVALID_BACKUP', 'rebuilt state head mismatch');
  if (rebuilt.digest !== manifest.stateDigest)
    throw new RuntimeError('INVALID_BACKUP', 'restored state digest mismatch');
}
