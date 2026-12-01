import { createRequire } from 'node:module';
import { packStoredJson, unpackStoredJson } from './stored-json.js';

export type Row = Record<string, string | number | bigint | null>;
export type SqlValue = string | number | bigint | null;
export interface Statement {
  run(...values: SqlValue[]): { lastInsertRowid: number | bigint; changes: number };
  get(...values: SqlValue[]): Row | undefined;
  all(...values: SqlValue[]): Row[];
  iterate(...values: SqlValue[]): IterableIterator<Row>;
  safeIntegers(value?: boolean): Statement;
}
export interface Database {
  function(name: string, options: { deterministic: boolean }, fn: (value: string) => string): void;
  prepare(sql: string): Statement;
  exec(sql: string): void;
  pragma(sql: string): unknown;
  transaction<T>(fn: () => T): { (): T; immediate(): T };
  backup(destination: string): Promise<unknown>;
  close(): void;
}
const NativeSqlite = createRequire(import.meta.url)('better-sqlite3') as new (
  path: string,
  options?: { readonly?: boolean; fileMustExist?: boolean },
) => Database;

export class Sqlite extends NativeSqlite {
  constructor(...args: ConstructorParameters<typeof NativeSqlite>) {
    super(...args);
    this.function('saturn_pack_json', { deterministic: true }, packStoredJson);
    this.function('saturn_unpack_json', { deterministic: true }, unpackStoredJson);
  }
}
