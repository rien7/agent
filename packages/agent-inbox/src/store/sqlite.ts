/**
 * SQLite store over an injected connection: `bun:sqlite` or `node:sqlite`
 * (`DatabaseSync`). Transactions are `BEGIN IMMEDIATE`, one at a time per
 * store; several inboxes share a file by `prefix`.
 */

import { checkPrefix, type Exec, type SqlValue, schema, sqlTx } from "./sql.ts";
import type { InboxStore, InboxTx } from "./types.ts";

/** The subset of bun:sqlite / node:sqlite this store uses. */
export interface SqlDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): SqlStatement;
}
export interface SqlStatement {
  run(...params: SqlValue[]): unknown;
  all(...params: SqlValue[]): unknown[];
}

export interface SqliteInboxOptions {
  db: SqlDatabase;
  /** Table name prefix (default "inbox_"). */
  prefix?: string;
}

export function createSqliteStore({
  db,
  prefix = "inbox_",
}: SqliteInboxOptions): InboxStore {
  const p = checkPrefix(prefix);
  for (const s of schema(p)) db.exec(s);
  const exec: Exec = async (sql, params = []) => {
    const st = db.prepare(sql);
    if (/^\s*SELECT/i.test(sql))
      return st.all(...params) as Record<string, unknown>[];
    st.run(...params);
    return [];
  };
  const tx: InboxTx = sqlTx(exec, "sqlite", p);
  let chain: Promise<unknown> = Promise.resolve();
  return {
    transaction<T>(fn: (t: InboxTx) => Promise<T>): Promise<T> {
      const run = chain.then(async () => {
        db.exec("BEGIN IMMEDIATE");
        try {
          const out = await fn(tx);
          db.exec("COMMIT");
          return out;
        } catch (e) {
          db.exec("ROLLBACK");
          throw e;
        }
      });
      chain = run.catch(() => undefined);
      return run;
    },
  };
}
