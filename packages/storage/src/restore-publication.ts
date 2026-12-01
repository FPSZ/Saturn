import { createHash } from 'node:crypto';
import { lstatSync, renameSync } from 'node:fs';
import { link } from 'node:fs/promises';
import path from 'node:path';
import { RuntimeError } from '@saturn-universe/core';
import { Sqlite } from './driver.js';

const unsupportedLinks = new Set(['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM']);

export function assertRestoreDestinationAvailable(destination: string, artifactRoot?: string): void {
  const targets = [destination, destination + '-wal', destination + '-shm'];
  if (artifactRoot) targets.push(artifactRoot);
  if (targets.some((target) => lstatSync(target, { throwIfNoEntry: false })))
    throw new RuntimeError('DESTINATION_EXISTS', 'restore destination exists');
}

export async function publishRestoredDatabase(source: string, destination: string): Promise<void> {
  assertRestoreDestinationAvailable(destination);
  try {
    await link(source, destination);
    return;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'EEXIST') throw new RuntimeError('DESTINATION_EXISTS', 'restore destination exists');
    // Windows can report unsupported hard links (such as on exFAT) as EISDIR.
    if (!unsupportedLinks.has(code ?? '') && !(process.platform === 'win32' && code === 'EISDIR'))
      throw error;
  }
  assertRestoreDestinationAvailable(destination);
  const name = path.basename(destination);
  const key = createHash('sha256')
    .update(process.platform === 'win32' ? name.toLowerCase() : name)
    .digest('hex');
  // Keep this file's identity stable. SQLite releases the publication lock even if the process exits.
  const lock = new Sqlite(path.join(path.dirname(destination), `.saturn-restore-${key}.lock`));
  try {
    lock
      .transaction(() => {
        assertRestoreDestinationAvailable(destination);
        renameSync(source, destination);
      })
      .immediate();
  } finally {
    lock.close();
  }
}
