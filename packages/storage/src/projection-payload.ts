import { createHash } from 'node:crypto';
import { RuntimeError } from '@saturn-universe/core';
import type { Database, Statement } from './driver.js';
import { largeJsonBytes, packStoredJson, unpackStoredJson } from './stored-json.js';

const sourcePaths: Record<string, readonly (readonly string[])[] | undefined> = {
  'message.user.added': [['message']],
  'message.assistant.added': [['message']],
  'surface.compacted': [['compaction', 'replacement']],
  'model.requested': [['request']],
  'model.responded': [['response']],
  'tool.call.requested': [['call'], ['definition']],
  'tool.call.settled': [['message'], ['message', 'result']],
  'tool.call.completed': [[], ['result']],
  'tool.call.failed': [[]],
  'tool.call.outcome_unknown': [[]],
  'tool.call.reconciled': [[], ['decision', 'result']],
};

function valueAtPath(payload: unknown, path: readonly string[]): unknown {
  let value = payload;
  for (const key of path) {
    if (typeof value !== 'object' || value === null || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

function jsonDigest(text: string): Buffer {
  return createHash('sha256').update(text).digest();
}

const inserts = new WeakMap<Database, Statement>();
export function indexProjectionPayloads(
  db: Database,
  position: bigint,
  type: string,
  payload: unknown,
): void {
  const paths = sourcePaths[type];
  if (!paths) return;
  let insert = inserts.get(db);
  if (!insert) {
    insert = db.prepare(
      'INSERT INTO projection_payload_sources (hash,position,path) VALUES(?,?,?) ON CONFLICT(hash) DO NOTHING',
    );
    inserts.set(db, insert);
  }
  for (const path of paths) {
    const value = valueAtPath(payload, path);
    if (typeof value !== 'object' || value === null) continue;
    const text = JSON.stringify(value);
    if (Buffer.byteLength(text) > largeJsonBytes)
      insert.run(jsonDigest(text), position, JSON.stringify(path));
  }
}

const lookups = new WeakMap<Database, Statement>();
export function storeProjectionPayload(db: Database, text: string): string {
  if (Buffer.byteLength(text) <= largeJsonBytes) return packStoredJson(text);
  let lookup = lookups.get(db);
  if (!lookup) {
    lookup = db
      .prepare(
        'SELECT s.position,s.path,e.payload_json FROM projection_payload_sources s JOIN events_decoded e USING(position) WHERE s.hash=?',
      )
      .safeIntegers();
    lookups.set(db, lookup);
  }
  const parent = lookup.get(jsonDigest(text));
  if (parent) {
    const path = JSON.parse(String(parent.path)) as string[];
    const payload = String(parent.payload_json);
    const original = path.length ? JSON.stringify(valueAtPath(JSON.parse(payload), path)) : payload;
    if (original === text) return JSON.stringify([String(parent.position), ...path]);
  }
  return packStoredJson(text);
}

export function decodeProjectionPayload(text: string | null, parent: string | null): string | null {
  if (text === null) return null;
  if (!text.startsWith('[')) return unpackStoredJson(text);
  if (parent === null) throw new RuntimeError('CORRUPT_DATABASE', 'missing projection payload event');
  const [, ...path] = JSON.parse(text) as string[];
  if (!path.length) return parent;
  const result = valueAtPath(JSON.parse(parent), path);
  if (result === undefined) throw new RuntimeError('CORRUPT_DATABASE', 'missing projection payload path');
  return JSON.stringify(result);
}

const projectionColumns = [
  [
    'session_messages',
    'generation,message_id,agent_session_id,run_id,turn_id,role,source_event_id,order_seq,order_part,active,superseded_by,message_json',
    ['message_json'],
  ],
  [
    'model_requests',
    'generation,request_id,requested_event_id,responded_event_id,agent_session_id,run_id,turn_id,step_id,status,request_json,response_json,assistant_message_id,failure_json,charged_usage_json,reserved_tokens,retry_at',
    ['request_json', 'response_json'],
  ],
  [
    'tool_calls',
    'generation,tool_call_id,agent_session_id,run_id,turn_id,assistant_message_id,provider_call_id,call_index,execution_key,policy_version,status,call_json,definition_json,result_message_id,result_json',
    ['call_json', 'definition_json', 'result_json'],
  ],
  [
    'tool_executions',
    'generation,attempt_id,tool_call_id,step_id,attempt_number,execution_key,executor_instance_id,host_epoch,started_at,status,observation_json,retry_at',
    ['observation_json'],
  ],
] satisfies [string, string, string[]][];

export const projectionPayloadMigration =
  `
CREATE TABLE projection_payload_sources (
  hash BLOB PRIMARY KEY CHECK(length(hash)=32),
  position INTEGER NOT NULL REFERENCES events(position),
  path TEXT NOT NULL CHECK(json_valid(path))
) STRICT, WITHOUT ROWID;
` +
  projectionColumns
    .map(([table, columnList, encoded]) => {
      const columns = columnList.split(',').map((column) =>
        encoded.includes(column)
          ? `saturn_decode_projection(t.${column}, (
        SELECT e.payload_json FROM events_decoded e WHERE e.position=
          CASE WHEN substr(t.${column},1,1)='[' THEN CAST(json_extract(t.${column},'$[0]') AS INTEGER) END
      )) AS ${column}`
          : `t.${column}`,
      );
      return `CREATE VIEW ${table}_decoded AS SELECT ${columns.join(',')} FROM ${table} t;`;
    })
    .join('\n');

export function migrateProjectionPayloads(db: Database): void {
  const types = Object.keys(sourcePaths);
  const events = db
    .prepare(
      `SELECT position,event_type,payload_json FROM events_decoded WHERE position>?
       AND event_type IN (${types.map(() => '?').join(',')}) ORDER BY position LIMIT 128`,
    )
    .safeIntegers();
  let position = 0n;
  for (;;) {
    const rows = events.all(position, ...types);
    if (!rows.length) break;
    for (const row of rows) {
      position = row.position as bigint;
      indexProjectionPayloads(db, position, String(row.event_type), JSON.parse(String(row.payload_json)));
    }
  }
  for (const [table, , columns] of projectionColumns) {
    const next = db
      .prepare(`SELECT rowid,${columns.join(',')} FROM ${table} WHERE rowid>? ORDER BY rowid LIMIT 128`)
      .safeIntegers();
    const updates = columns.map((column) => db.prepare(`UPDATE ${table} SET ${column}=? WHERE rowid=?`));
    let cursor = 0n;
    for (;;) {
      const rows = next.all(cursor);
      if (!rows.length) break;
      for (const row of rows) {
        cursor = row.rowid as bigint;
        columns.forEach((column, i) => {
          const stored = row[column];
          if (typeof stored !== 'string') return;
          const encoded = storeProjectionPayload(db, unpackStoredJson(stored));
          if (stored !== encoded) updates[i]!.run(encoded, cursor);
        });
      }
    }
  }
}
