/**
 * Postgres store over an injected client (PGlite, node-postgres via
 * `fromNodePg`, Bun.sql via `fromBunSql`; see `@rien7/agent/index/pg`).
 * Writers of one stream are serialised by locking its row (`FOR UPDATE`),
 * so the held check and seq allocation hold across connections.
 */

import type { PgClient, PgQueryable } from "@rien7/agent-index/pg";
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
  wakeMigration,
  wipedMigration,
} from "./sql.ts";
import { type InboxStore, revBefore, type StoreOptions } from "./types.ts";

export interface PgInboxOptions extends StoreOptions {
  client: PgClient;
  /** Table name prefix. Default: inboxDefaults.pgStore.prefix. */
  prefix?: string;
}

const placeholders = (sql: string) => {
  let n = 0;
  return sql.replace(/\?/g, () => `$${++n}`);
};

const execOf =
  (c: PgQueryable): Exec =>
  async (sql, params = []) =>
    (await c.query(placeholders(sql), params)).rows as Record<
      string,
      unknown
    >[];

/** Bring an older database up to date (`bridgeMigration`, `viaMigration`, `wipedMigration`, `wakeMigration`); nothing to do in any other. */
async function migrate(tx: PgQueryable, p: string): Promise<void> {
  const q = execOf(tx);
  const m = bridgeMigration(p, "pg");
  const via = viaMigration(p, "pg");
  const is = async (old: string) => (await q(old)).length > 0;
  const wiped = wipedMigration(p, "pg");
  const wake = wakeMigration(p, "pg");
  if (
    !(await is(m.old)) &&
    !(await is(via.old)) &&
    !(await is(wiped.old)) &&
    !(await is(wake.old))
  )
    return;
  await q(
    `LOCK TABLE ${p}stream, ${p}binding, ${p}entry, ${p}cursor IN ACCESS EXCLUSIVE MODE`,
  );
  // Another process may have done it while this one waited for the lock.
  if (await is(m.old)) {
    for (const s of m.renames) await q(s);
    for (const r of await q(m.streams))
      await q(m.update, [renameBindings(String(r.bindings)), String(r.id)]);
  }
  if (await is(via.old)) for (const s of via.steps) await q(s);
  if (await is(wiped.old)) for (const s of wiped.steps) await q(s);
  if (await is(wake.old)) for (const s of wake.steps) await q(s);
}

export async function createPgStore({
  client,
  prefix = inboxDefaults.pgStore.prefix,
  firstRev,
}: PgInboxOptions): Promise<InboxStore> {
  const p = checkPrefix(prefix);
  const last = revBefore(firstRev);
  await client.transaction(async (tx) => {
    await migrate(tx, p);
    for (const s of schema(p, "pg")) await tx.query(s);
    const { rows } = await tx.query(`SELECT rev FROM ${p}rev WHERE id = 1`);
    if (Number((rows[0] as { rev: unknown } | undefined)?.rev) === 0)
      for (const s of startAfter(p, "pg", last)) await tx.query(s);
  });
  return {
    transaction: (fn) =>
      client.transaction((tx) => fn(sqlTx(execOf(tx), "pg", p))),
  };
}
