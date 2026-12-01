import { RuntimeError } from '@saturn-universe/core';
import type { Database } from './driver.js';
import { canonicalDigest } from './integrity.js';
import { migration } from './migration.js';
import { teamProjectionMigration } from './team-migration.js';

// The current format retains both ledger rows. Connection settings belong to the worker.
const schemaLedger = (
  [
    [1, migration],
    [2, teamProjectionMigration],
  ] as const
).map(([version, sql]) => ({
  version,
  checksum: canonicalDigest(sql),
  sql: version === 1 ? sql.replace(/^PRAGMA .*;\n/gm, '') : sql,
}));

// The caller holds a write transaction through schema initialization and lease acquisition.
export function initializeDatabaseSchema(database: Database): boolean {
  const initialized = Boolean(
    database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='schema_migrations'").get(),
  );
  if (initialized) {
    const applied = database.prepare('SELECT version,checksum FROM schema_migrations ORDER BY version').all();
    if (
      applied.length !== schemaLedger.length ||
      schemaLedger.some(({ version, checksum }, index) => {
        const record = applied[index]!;
        return record.version !== version || record.checksum !== checksum;
      })
    ) {
      throw new RuntimeError('MIGRATION_REQUIRED', 'unsupported schema version or checksum');
    }
    return false;
  }

  if (database.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get())
    throw new RuntimeError('MIGRATION_REQUIRED', 'database has no Saturn schema ledger');

  database.exec(schemaLedger.map(({ sql }) => sql).join('\n'));
  const record = database.prepare(
    'INSERT INTO schema_migrations (version,checksum,applied_at) VALUES(?,?,?)',
  );
  const appliedAt = new Date().toISOString();
  for (const { version, checksum } of schemaLedger) record.run(version, checksum, appliedAt);
  return true;
}
