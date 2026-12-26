/**
 * SQLite store over an injected connection: `bun:sqlite` or `node:sqlite`
 * (`DatabaseSync`). Transactions are `BEGIN IMMEDIATE`, one at a time per
 * store; several inboxes share a file by `prefix`.
 */

import type { SqlDatabase } from "@rien7/agent-index";
import { inboxDefaults } from "../defaults.ts";
import { checkPrefix, type Exec, schema, sqlTx } from "./sql.ts";
import type { InboxStore, InboxTx } from "./types.ts";

export interface SqliteInboxOptions {
  db: SqlDatabase;
  /** Table name prefix. Default: inboxDefaults.sqliteStore.prefix. */
  prefix?: string;
}

export function createSqliteStore({
  db,
  prefix = inboxDefaults.sqliteStore.prefix,
}: SqliteInboxOptions): InboxStore {
  const p = checkPrefix(prefix);
  // Other processes may hold the write lock for a moment: wait, do not fail.
  db.exec(`PRAGMA busy_timeout = ${inboxDefaults.sqliteStore.busyTimeoutMs}`);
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
