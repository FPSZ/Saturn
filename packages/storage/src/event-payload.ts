import { createHash } from 'node:crypto';
import type { Database, Statement } from './driver.js';
import { compressStoredJson, eventBlobPrefix, largeJsonBytes } from './stored-json.js';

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
  return eventBlobPrefix + hash.toString('hex') + '"';
}
