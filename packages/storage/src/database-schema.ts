import { RuntimeError } from '@saturn-universe/core';
import type { Database } from './driver.js';
import { canonicalDigest } from './integrity.js';
import { migration } from './migration.js';
import { teamProjectionMigration } from './team-migration.js';

// Version 3 keeps JSON objects readable alongside packed values. Rewrite rows and
// restore the append-only guard in the same transaction as the ledger update.
const packedJsonMigration = `
DROP TRIGGER events_no_update;
UPDATE events SET payload_json=saturn_pack_json(payload_json) WHERE length(CAST(payload_json AS BLOB))>=1024;
CREATE TRIGGER events_no_update BEFORE UPDATE ON events BEGIN
  SELECT RAISE(ABORT, 'events are append-only');
END;
UPDATE checkpoints SET snapshot_json=saturn_pack_json(snapshot_json) WHERE length(CAST(snapshot_json AS BLOB))>=1024;
UPDATE session_messages SET message_json=saturn_pack_json(message_json) WHERE length(CAST(message_json AS BLOB))>=1024;
UPDATE model_requests SET request_json=saturn_pack_json(request_json) WHERE length(CAST(request_json AS BLOB))>=1024;
UPDATE model_requests SET response_json=saturn_pack_json(response_json) WHERE length(CAST(response_json AS BLOB))>=1024;
UPDATE tool_calls SET definition_json=saturn_pack_json(definition_json) WHERE length(CAST(definition_json AS BLOB))>=1024;
UPDATE tool_calls SET result_json=saturn_pack_json(result_json) WHERE length(CAST(result_json AS BLOB))>=1024;
UPDATE tool_executions SET observation_json=saturn_pack_json(observation_json) WHERE length(CAST(observation_json AS BLOB))>=1024;
CREATE VIEW events_decoded AS SELECT
  position,event_id,envelope_version,event_type,event_version,workspace_id,scope_kind,session_id,run_id,
  agent_id,agent_session_id,stream_id,stream_seq,occurred_at,recorded_at,correlation_id,causation_id,
  command_id,command_hash,command_event_index,command_event_count,actor_json,traceparent,links_json,
  saturn_unpack_json(payload_json) AS payload_json FROM events;
`;
const schemaLedger = (
  [
    [1, migration],
    [2, teamProjectionMigration],
    [3, packedJsonMigration],
  ] as const
).map(([version, sql]) => ({
  version,
  checksum: canonicalDigest(sql),
  sql: version === 1 ? sql.replace(/^PRAGMA .*;\n/gm, '') : sql,
}));

// The caller holds a write transaction through schema initialization and lease acquisition.
export function initializeDatabaseSchema(database: Database) {
  let appliedCount = 0;
  const initialized = Boolean(
    database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='schema_migrations'").get(),
  );
  if (initialized) {
    const applied = database.prepare('SELECT version,checksum FROM schema_migrations ORDER BY version').all();
    if (
      (applied.length !== 2 && applied.length !== schemaLedger.length) ||
      schemaLedger.slice(0, applied.length).some(({ version, checksum }, index) => {
        const record = applied[index]!;
        return record.version !== version || record.checksum !== checksum;
      })
    ) {
      throw new RuntimeError('MIGRATION_REQUIRED', 'unsupported schema version or checksum');
    }
    if (applied.length === schemaLedger.length) return false;
    appliedCount = applied.length;
  } else if (database.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get())
    throw new RuntimeError('MIGRATION_REQUIRED', 'database has no Saturn schema ledger');

  const pending = schemaLedger.slice(appliedCount);
  database.exec(pending.map(({ sql }) => sql).join('\n'));
  const record = database.prepare(
    'INSERT INTO schema_migrations (version,checksum,applied_at) VALUES(?,?,?)',
  );
  const appliedAt = new Date().toISOString();
  for (const { version, checksum } of pending) record.run(version, checksum, appliedAt);
  return !initialized;
}
