/**
 * SQLite store over an injected connection: `bun:sqlite` or `node:sqlite`
 * (`DatabaseSync`). Transactions are `BEGIN IMMEDIATE`, one at a time per
 * store; several inboxes share a file by `prefix`.
 */

import type { SqlDatabase } from "@rien7/agent-index";
import { inboxDefaults } from "../defaults.ts";
import {
  bridgeMigration,
  checkPrefix,
  type Exec,
  renameBindings,
  schema,
  sqlTx,
  startAfter,
  viaMigration,
  wipedMigration,
} from "./sql.ts";
import {
  type InboxStore,
  type InboxTx,
  revBefore,
  type StoreOptions,
} from "./types.ts";

export interface SqliteInboxOptions extends StoreOptions {
  db: SqlDatabase;
  /** Table name prefix. Default: inboxDefaults.sqliteStore.prefix. */
  prefix?: string;
}

/** Bring an older database up to date (`bridgeMigration`, `viaMigration`, `wipedMigration`); nothing to do in any other. */
function migrate(db: SqlDatabase, p: string): void {
  const m = bridgeMigration(p, "sqlite");
  const via = viaMigration(p, "sqlite");
  const wiped = wipedMigration(p, "sqlite");
  const is = (old: string) => db.prepare(old).all().length > 0;
  if (!is(m.old) && !is(via.old) && !is(wiped.old)) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    // Another process may have done it while this one waited for the lock.
    if (is(m.old)) {
      for (const s of m.renames) db.exec(s);
      const rows = db.prepare(m.streams).all() as {
        id: string;
        bindings: string;
      }[];
      for (const r of rows)
        db.prepare(m.update).run(renameBindings(r.bindings), r.id);
    }
    if (is(via.old)) for (const s of via.steps) db.exec(s);
    if (is(wiped.old)) for (const s of wiped.steps) db.exec(s);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export function createSqliteStore({
  db,
  prefix = inboxDefaults.sqliteStore.prefix,
  firstRev,
}: SqliteInboxOptions): InboxStore {
  const p = checkPrefix(prefix);
  const last = revBefore(firstRev);
  // Other processes may hold the write lock for a moment: wait, do not fail.
  db.exec(`PRAGMA busy_timeout = ${inboxDefaults.sqliteStore.busyTimeoutMs}`);
  migrate(db, p);
  for (const s of [...schema(p, "sqlite"), ...startAfter(p, "sqlite", last)])
    db.exec(s);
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
