import { createHash } from 'node:crypto';
import { RuntimeError } from '@saturn-universe/core';
import type { Database, Statement } from './driver.js';
import { compressStoredJson, decompressStoredJson, largeJsonBytes, unpackStoredJson } from './stored-json.js';

const prefix = '"sha256:';
const statements = new WeakMap<Database, { find: Statement; insert: Statement }>();

export function storeEventPayload(db: Database, text: string): string {
  if (Buffer.byteLength(text) <= largeJsonBytes) return text;
  const input = Buffer.from(text);
  const hash = createHash('sha256').update(input).digest();
  let queries = statements.get(db);
  if (!queries) {
    queries = {
      find: db.prepare('SELECT 1 FROM blobs WHERE hash=?'),
      insert: db.prepare('INSERT INTO blobs (hash,zstd) VALUES(?,?)'),
    };
    statements.set(db, queries);
  }
  if (!queries.find.get(hash)) queries.insert.run(hash, compressStoredJson(input));
  return prefix + hash.toString('hex') + '"';
}

export function decodeEventPayload(text: string, compressed: Buffer | null): string {
  if (!text.startsWith(prefix)) return unpackStoredJson(text);
  if (!compressed) throw new RuntimeError('CORRUPT_DATABASE', 'missing event payload blob');
  const bytes = decompressStoredJson(compressed);
  if (prefix + createHash('sha256').update(bytes).digest('hex') + '"' !== text)
    throw new RuntimeError('CORRUPT_DATABASE', 'event payload blob digest mismatch');
  return bytes.toString('utf8');
}
