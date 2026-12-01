import { createRequire } from 'node:module';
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
  prepare(sql: string): Statement;
  exec(sql: string): void;
  pragma(sql: string): unknown;
  transaction<T>(fn: () => T): { (): T; immediate(): T };
  backup(destination: string): Promise<unknown>;
  close(): void;
}
export const Sqlite = createRequire(import.meta.url)('better-sqlite3') as new (
  path: string,
  options?: { readonly?: boolean; fileMustExist?: boolean },
) => Database;
