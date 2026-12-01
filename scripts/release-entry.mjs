import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

async function main() {
  // Windows 8.3 aliases can otherwise give the same Cordis file two module URLs.
  const entry = pathToFileURL(await realpath(fileURLToPath(import.meta.url)));
  const release = JSON.parse(await readFile(new URL('./release.json', entry), 'utf8'));
  if (
    release.os !== process.platform ||
    release.arch !== process.arch ||
    release.abi !== process.versions.modules
  )
    throw new Error('Use the archive for this platform and the Node.js ABI listed in release.json');
  const [action, ...args] = process.argv.slice(2);
  const archiveCommands = ['backup', 'restore'];
  const archiveTopic = action === 'help' ? args[0] : action;
  if (
    archiveCommands.includes(archiveTopic) &&
    args.length === 1 &&
    (action === 'help' || ['--help', '-h'].includes(args[0]))
  ) {
    console.log(`saturn ${archiveTopic} WORKSPACE BACKUP_DB`);
    return;
  }
  if (action === 'host') {
    process.argv.splice(2, 1);
    await import(new URL('./node_modules/@saturn-universe/runtime-host/dist/index.js', entry));
    return;
  }
  if (action === 'cli') {
    process.argv.splice(2, 1);
    await import(new URL('./node_modules/@saturn-universe/cli/dist/index.js', entry));
    return;
  }

  if (!archiveCommands.includes(action)) {
    await import(new URL('./node_modules/@saturn-universe/cli/dist/index.js', entry));
    return;
  }
  if (args.length !== 2) throw new Error(`See saturn ${action} --help`);
  const root = await realpath(args[0]);
  const dataDir = path.join(root, '.saturn');
  const filename = path.join(dataDir, 'runtime.sqlite');
  const backupFile = path.resolve(args[1]);
  if (action === 'backup') await stat(filename);
  else await mkdir(dataDir, { recursive: true });
  const { acquireOwnership } = await import('./node_modules/@saturn-universe/runtime-host/dist/ownership.js');
  const { openSqliteStore, restoreSqliteBackup } = await import('@saturn-universe/storage');
  const key = createHash('sha256')
    .update(process.platform === 'win32' ? root.toLowerCase() : root)
    .digest('hex');
  const owner = await acquireOwnership(key, dataDir);
  try {
    if (action === 'restore') {
      console.log(
        JSON.stringify(
          await restoreSqliteBackup({ source: backupFile, destination: filename, instanceId: randomUUID() }),
        ),
      );
    } else {
      // Opening an older database with the current store runs migrations.
      // Take a consistent SQLite snapshot first so backup never upgrades its source.
      const { default: Database } = await import('better-sqlite3');
      const stage = await mkdtemp(path.join(tmpdir(), 'saturn-backup-'));
      try {
        const snapshot = path.join(stage, 'runtime.sqlite');
        const source = new Database(filename, { readonly: true, fileMustExist: true });
        try {
          await source.backup(snapshot);
        } finally {
          source.close();
        }
        const store = await openSqliteStore({
          filename: snapshot,
          artifactRoot: path.join(dataDir, 'artifacts'),
          instanceId: randomUUID(),
        });
        try {
          console.log(JSON.stringify(await store.backup(backupFile)));
        } finally {
          await store.close();
        }
      } finally {
        await rm(stage, { recursive: true, force: true });
      }
    }
  } finally {
    await owner.release();
  }
}

main().catch((error) => {
  console.error(error.code ?? error.message);
  process.exitCode = 1;
});
