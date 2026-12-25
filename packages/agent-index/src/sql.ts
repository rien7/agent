/**
 * The subset of `bun:sqlite` / `node:sqlite` (`DatabaseSync`) the SQLite
 * backends use, so either connection can be passed. Shared by every
 * package with a SQLite backend, like `PgClient` for Postgres.
 */

export interface SqlDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): SqlStatement;
}
export interface SqlStatement {
  run(...params: SqlValue[]): unknown;
  get(...params: SqlValue[]): unknown;
  all(...params: SqlValue[]): unknown[];
}
export type SqlValue = string | number | null;
