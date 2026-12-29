/**
 * Where the kit keeps what must outlive the process: one key-value table,
 * JSON values, beside the inbox's tables in the same database. The kit
 * splits it by key prefix (`run/`, `ctx/`, `kv/`, `jobs/`); see `kitStore`.
 *
 * `put(key, undefined)` deletes. Values come back as copies. On SQLite every
 * call waits for the connection's queue (`sqlQueue`), so a write never lands
 * in the inbox's open transaction.
 */

import { type SqlDatabase, sqlQueue, sqlSetup } from "@rien7/agent-index";
import type { PgClient } from "@rien7/agent-index/pg";
import { kitDefaults } from "./defaults.ts";
import type { KeyValue } from "./types.ts";

const checkPrefix = (prefix: string) => {
  if (!/^[a-z_][a-z0-9_]*$/i.test(prefix))
    throw new Error(`invalid prefix: ${prefix}`);
  return prefix;
};

export function memoryKv(): KeyValue & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    get: async (k) => {
      const v = data.get(k);
      return v === undefined ? undefined : JSON.parse(v);
    },
    put: async (k, v) => {
      if (v === undefined) data.delete(k);
      else data.set(k, JSON.stringify(v));
    },
  };
}

/** Keys under `prefix` of `kv`, as a store of their own. */
export function prefixKv(kv: KeyValue, prefix: string): KeyValue {
  return {
    get: (k) => kv.get(prefix + k),
    put: (k, v) => kv.put(prefix + k, v),
  };
}

export interface SqliteKvOptions {
  /** `bun:sqlite` or `node:sqlite` (`DatabaseSync`). */
  db: SqlDatabase;
  /** Table name prefix: the table is `<prefix>kv`. Default: kitDefaults.kv.prefix. */
  prefix?: string;
}

export function sqliteKv({
  db,
  prefix = kitDefaults.kv.prefix,
}: SqliteKvOptions): KeyValue {
  const t = `${checkPrefix(prefix)}kv`;
  sqlSetup(db, () =>
    db.exec(
      `CREATE TABLE IF NOT EXISTS ${t} (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    ),
  );
  const get = db.prepare(`SELECT value FROM ${t} WHERE key = ?`);
  const put = db.prepare(
    `INSERT INTO ${t} (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  );
  const del = db.prepare(`DELETE FROM ${t} WHERE key = ?`);
  return {
    get: (k) =>
      sqlQueue(db, () => {
        const row = get.get(k) as { value: string } | null | undefined;
        return row ? JSON.parse(row.value) : undefined;
      }),
    put: (k, v) =>
      sqlQueue(db, () => {
        if (v === undefined) del.run(k);
        else put.run(k, JSON.stringify(v), new Date().toISOString());
      }),
  };
}

export interface PgKvOptions {
  /** PGlite, node-postgres (`fromNodePg`), Bun.sql (`fromBunSql`); see `@rien7/agent/index/pg`. */
  client: PgClient;
  /** Table name prefix: the table is `<prefix>kv`. Default: kitDefaults.kv.prefix. */
  prefix?: string;
}

export async function pgKv({
  client,
  prefix = kitDefaults.kv.prefix,
}: PgKvOptions): Promise<KeyValue> {
  const t = `${checkPrefix(prefix)}kv`;
  await client.query(
    `CREATE TABLE IF NOT EXISTS ${t} (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
  );
  return {
    get: async (k) => {
      const { rows } = await client.query(
        `SELECT value FROM ${t} WHERE key = $1`,
        [k],
      );
      const row = rows[0] as { value: string } | undefined;
      return row ? JSON.parse(row.value) : undefined;
    },
    put: async (k, v) => {
      if (v === undefined)
        await client.query(`DELETE FROM ${t} WHERE key = $1`, [k]);
      else
        await client.query(
          `INSERT INTO ${t} (key, value, updated_at) VALUES ($1, $2, now()) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now()`,
          [k, JSON.stringify(v)],
        );
    },
  };
}
