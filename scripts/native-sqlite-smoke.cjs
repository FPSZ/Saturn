const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const Database = require('better-sqlite3');

async function runSmokeTest() {
  const artifactRoot = path.join(root, '.tmp');
  fs.mkdirSync(artifactRoot, { recursive: true });
  const artifactDir = fs.mkdtempSync(path.join(artifactRoot, 'sqlite-smoke-'));
  const databasePath = path.join(artifactDir, 'sqlite-smoke.sqlite');
  const backupPath = path.join(artifactDir, 'sqlite-smoke.backup.sqlite');
  let database;
  try {
    database = new Database(databasePath);
    const sqliteVersion = database.prepare('SELECT sqlite_version() AS version').get().version;
    const compileOptions = database
      .prepare('PRAGMA compile_options')
      .all()
      .map((row) => row.compile_options);
    assert.equal(typeof sqliteVersion, 'string');
    assert.ok(compileOptions.length > 0);

    database.pragma('foreign_keys = ON');
    database.pragma('journal_mode = WAL');
    database.pragma('synchronous = FULL');
    database.pragma('busy_timeout = 5000');
    assert.equal(database.pragma('foreign_keys', { simple: true }), 1);
    assert.equal(database.pragma('journal_mode', { simple: true }), 'wal');
    assert.equal(database.pragma('synchronous', { simple: true }), 2);
    assert.equal(database.pragma('busy_timeout', { simple: true }), 5000);

    database.exec(`
      CREATE TABLE parent (id INTEGER PRIMARY KEY, label TEXT NOT NULL UNIQUE);
      CREATE TABLE child (
        id INTEGER PRIMARY KEY,
        parent_id INTEGER NOT NULL REFERENCES parent(id),
        label TEXT NOT NULL UNIQUE
      );
    `);
    const insertParent = database.prepare('INSERT INTO parent (label) VALUES (?)');
    const insertChild = database.prepare('INSERT INTO child (parent_id, label) VALUES (?, ?)');
    const commit = database.transaction(() => {
      const parent = insertParent.run('committed');
      insertChild.run(parent.lastInsertRowid, 'child-committed');
    });
    commit();
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM parent').get().count, 1);

    const rollback = database.transaction(() => {
      const parent = insertParent.run('rolled-back');
      insertChild.run(parent.lastInsertRowid, 'child-rolled-back');
      insertChild.run(parent.lastInsertRowid, 'child-rolled-back');
    });
    assert.throws(() => rollback(), /UNIQUE constraint failed/);
    assert.equal(
      database.prepare("SELECT COUNT(*) AS count FROM parent WHERE label = 'rolled-back'").get().count,
      0,
    );

    await database.backup(backupPath);
    const backup = new Database(backupPath, { readonly: true });
    try {
      assert.equal(backup.prepare('SELECT COUNT(*) AS count FROM child').get().count, 1);
    } finally {
      backup.close();
    }
    console.log(JSON.stringify({ sqliteVersion, compileOptions, checks: 'passed', artifactDir }));
  } finally {
    if (database?.open) {
      database.close();
    }
    console.log(`SQLite smoke artifacts retained at ${artifactDir}`);
  }
}

runSmokeTest().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
