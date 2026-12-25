/**
 * Postgres store over an injected client (PGlite, node-postgres via
 * `fromNodePg`, Bun.sql via `fromBunSql`; see `@rien7/agent-index/pg`).
 * Writers of one stream are serialised by locking its row (`FOR UPDATE`),
 * so the held check and seq allocation hold across connections.
 */

import type { PgClient, PgQueryable } from "@rien7/agent-index/pg";
import { checkPrefix, type Exec, schema, sqlTx } from "./sql.ts";
import type { InboxStore } from "./types.ts";

export interface PgInboxOptions {
  client: PgClient;
  /** Table name prefix (default "inbox_"). */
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

export async function createPgStore({
  client,
  prefix = "inbox_",
}: PgInboxOptions): Promise<InboxStore> {
  const p = checkPrefix(prefix);
  await client.transaction(async (tx) => {
    for (const s of schema(p)) await tx.query(s);
  });
  return {
    transaction: (fn) =>
      client.transaction((tx) => fn(sqlTx(execOf(tx), "pg", p))),
  };
}
