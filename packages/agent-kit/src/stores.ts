/**
 * Where the kit keeps what must outlive the process: one key-value table,
 * JSON values, beside the inbox's tables in the same database. The kit
 * splits it by key prefix (`run/`, `ctx/`, `kv/`).
 *
 * `put(key, undefined)` deletes. Values come back as copies. On SQLite every
 * call waits for the connection's queue (`sqlQueue`), so a write never lands
 * in the inbox's open transaction.
 *
 * `update` is a transaction of its own on SQLite, begun and ended in one turn
 * of the queue. On Postgres it writes only over the row version it read
 * (`xmin`), and reads again when another writer was first. A row lock would
 * not do: a key that is not there yet has no row to lock.
 */

import {
  type SqlDatabase,
  sqlQueue,
  sqlSecureDelete,
  sqlSetup,
  sqlTruncateWal,
} from "@rien7/agent-index";
import type { PgClient } from "@rien7/agent-index/pg";
import { kitDefaults } from "./defaults.ts";
import type { KeyValue } from "./types.ts";

const checkPrefix = (prefix: string) => {
  if (!/^[a-z_][a-z0-9_]*$/i.test(prefix))
    throw new Error(`invalid prefix: ${prefix}`);
  return prefix;
};

/** Refuse a store that lacks part of the port (`KeyValue`), where it is given. */
export function checkKv<K extends KeyValue>(kv: K): K {
  const lacks = (["get", "put", "update", "list"] as const).filter(
    (m) => typeof kv?.[m] !== "function",
  );
  if (lacks.length > 0)
    throw new Error(
      `this key-value store has no ${lacks.map((m) => `\`${m}\``).join(", ")}: a KeyValue needs get, put, update and list`,
    );
  return kv;
}

/** What `fn` makes of a stored text, as text; `undefined`: nothing is to be stored. */
function changed(
  fn: (value: unknown) => unknown,
  text: string | undefined,
): string | undefined {
  const next = fn(text === undefined ? undefined : JSON.parse(text));
  if (typeof (next as PromiseLike<unknown> | null)?.then === "function")
    throw new Error("the function given to `update` must be synchronous");
  return JSON.stringify(next);
}
const parsed = (text: string | undefined) =>
  text === undefined ? undefined : JSON.parse(text);

export function memoryKv(): KeyValue & { data: Map<string, string> } {
  const data = new Map<string, string>();
  const set = (k: string, v: string | undefined) => {
    if (v === undefined) data.delete(k);
    else data.set(k, v);
  };
  return {
    data,
    get: async (k) => parsed(data.get(k)),
    put: async (k, v) => set(k, JSON.stringify(v)),
    update: async (k, fn) => {
      const next = changed(fn, data.get(k));
      set(k, next);
      return parsed(next);
    },
    list: async (prefix) =>
      [...data]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, v]) => ({ key, value: JSON.parse(v) })),
  };
}

/**
 * Keys under `prefix` of `kv`, as a store of their own. The prefix is put in
 * front as it is: end it with a separator, and make its parts with
 * `keySegment`.
 */
export function prefixKv(kv: KeyValue, prefix: string): KeyValue {
  checkKv(kv);
  return {
    get: (k) => kv.get(prefix + k),
    put: (k, v) => kv.put(prefix + k, v),
    update: (k, fn) => kv.update(prefix + k, fn),
    list: async (p) =>
      (await kv.list(prefix + p)).map(({ key, value }) => ({
        key: key.slice(prefix.length),
        value,
      })),
  };
}

/**
 * Rename every key under `from` to the same under `to`, both ending with a
 * separator. For a store whose keys were written under another prefix, once,
 * while nothing else uses them. A key that is there already is kept; the old
 * one goes. Cut short, it goes on when called again. Returns how many moved.
 */
export async function moveKeys(
  kv: KeyValue,
  from: string,
  to: string,
): Promise<number> {
  for (const p of [from, to])
    if (!/[/|]$/.test(p))
      throw new Error(`a prefix ends with / or |: ${JSON.stringify(p)}`);
  if (to.startsWith(from) || from.startsWith(to))
    throw new Error(`${from} and ${to} hold each other's keys`);
  const rows = await checkKv(kv).list(from);
  for (const { key, value } of rows) {
    await kv.update(to + key.slice(from.length), (there) =>
      there === undefined ? value : there,
    );
    await kv.put(key, undefined);
  }
  return rows.length;
}

/**
 * The first string after every one that starts with `prefix`, by code point
 * (the order of SQLite's `BINARY` and Postgres' `"C"`); null: there is none.
 * A range, not `LIKE`: the key's index serves it, case counts, and no
 * character needs escaping.
 */
function after(prefix: string): string | null {
  const points = [...prefix].map((c) => c.codePointAt(0) as number);
  for (let last = points.pop(); last !== undefined; last = points.pop()) {
    if (last === 0x10ffff) continue;
    // No string has half of a surrogate pair here.
    const next = last === 0xd7ff ? 0xe000 : last + 1;
    return String.fromCodePoint(...points, next);
  }
  return null;
}

export interface SqliteKvOptions {
  /** `bun:sqlite` or `node:sqlite` (`DatabaseSync`). */
  db: SqlDatabase;
  /** Table name prefix: the table is `<prefix>kv`. Default: kitDefaults.kv.prefix. */
  prefix?: string;
  /**
   * Leave nothing of a deleted value in the database's files: `true` for every
   * key, or those it says. It turns on `secure_delete` for the connection (all
   * its tables), and empties the WAL after such a key is deleted, and once at
   * the start. Another connection that is reading keeps the WAL from being
   * emptied; it is tried again until it is. Default: off, as SQLite does it.
   */
  erase?: boolean | ((key: string) => boolean);
  /**
   * A second connection to the same file for `get` and `list`, which then do
   * not wait for what is queued on `db`. It can be opened read-only. The
   * database has to be in WAL mode. They see what is committed: not a write
   * that was not awaited, nor one of a transaction still open. Default: none,
   * everything is in turn on `db`.
   */
  reader?: SqlDatabase;
  /** Call `fn` once, `ms` from now (`erase` trying again). Default: a timer that does not keep the process running. */
  after?: (ms: number, fn: () => void) => void;
}

const timer = (ms: number, fn: () => void) => {
  setTimeout(fn, ms).unref?.();
};

/** Refuse a reader that would not see, or would hold up, what `db` writes. */
function checkReader(db: SqlDatabase, reader: SqlDatabase) {
  if (reader === db)
    throw new Error(
      "sqliteKv: `reader` has to be another connection than `db`",
    );
  const fileOf = (c: SqlDatabase) =>
    (
      c.prepare("PRAGMA database_list").all() as {
        name: string;
        file: string;
      }[]
    ).find((x) => x.name === "main")?.file;
  const file = fileOf(db);
  if (!file || file !== fileOf(reader))
    throw new Error(
      "sqliteKv: `reader` has to be open on the same file as `db`",
    );
  const { journal_mode: mode } = db.prepare("PRAGMA journal_mode").get() as {
    journal_mode: string;
  };
  if (mode !== "wal")
    throw new Error(
      `sqliteKv: \`reader\` needs the database in WAL mode, and it is in \`${mode}\`: a reader and a writer would lock each other out`,
    );
}

export function sqliteKv({
  db,
  prefix = kitDefaults.kv.prefix,
  erase = false,
  reader,
  after: wait = timer,
}: SqliteKvOptions): KeyValue {
  const t = `${checkPrefix(prefix)}kv`;
  if (reader) checkReader(db, reader);
  sqlSetup(db, () => {
    // Another process may be writing: wait for it instead of failing.
    db.exec(`PRAGMA busy_timeout = ${kitDefaults.kv.busyTimeoutMs}`);
    db.exec(
      `CREATE TABLE IF NOT EXISTS ${t} (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    );
    if (erase) sqlSecureDelete(db);
  });
  reader?.exec(`PRAGMA busy_timeout = ${kitDefaults.kv.busyTimeoutMs}`);
  const source = reader ?? db;
  const value = `SELECT value FROM ${t} WHERE key = ?`;
  // `update` reads in its own transaction, so on its own connection.
  const own = db.prepare(value);
  const get = reader ? reader.prepare(value) : own;
  const put = db.prepare(
    `INSERT INTO ${t} (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  );
  const del = db.prepare(`DELETE FROM ${t} WHERE key = ?`);
  const from = source.prepare(
    `SELECT key, value FROM ${t} WHERE key >= ? ORDER BY key`,
  );
  const range = source.prepare(
    `SELECT key, value FROM ${t} WHERE key >= ? AND key < ? ORDER BY key`,
  );
  const read = (from: typeof get, k: string) =>
    (from.get(k) as { value: string } | null | undefined)?.value;
  const write = (k: string, v: string | undefined) => {
    if (v === undefined) del.run(k);
    else put.run(k, v, new Date().toISOString());
  };
  let again = false;
  /** Empty the WAL, now or as soon as no reader is in the way. What was asked for is done, so it never fails that. */
  const empty = async () => {
    // An error is not a reader in the way (the connection was closed, say).
    if (await sqlTruncateWal(db).catch(() => true)) return;
    if (again) return;
    again = true;
    wait(kitDefaults.kv.eraseRetryMs, () => {
      again = false;
      void empty();
    });
  };
  const deleted = async (k: string) => {
    if (typeof erase === "function" ? erase(k) : erase) await empty();
  };
  // What a process that ended before it could, or a busy reader, left.
  if (erase) void empty();
  return {
    get: (k) => sqlQueue(source, () => parsed(read(get, k))),
    async put(k, v) {
      const text = JSON.stringify(v);
      await sqlQueue(db, () => write(k, text));
      if (text === undefined) await deleted(k);
    },
    async update(k, fn) {
      let gone = false;
      const out = await sqlQueue(db, () => {
        // Begun and ended without a wait between, so no one meets it open.
        db.exec("BEGIN IMMEDIATE");
        try {
          const was = read(own, k);
          const next = changed(fn, was);
          write(k, next);
          db.exec("COMMIT");
          gone = was !== undefined && next === undefined;
          return parsed(next);
        } catch (e) {
          db.exec("ROLLBACK");
          throw e;
        }
      });
      if (gone) await deleted(k);
      return out;
    },
    list: (prefix) =>
      sqlQueue(source, () => {
        const end = after(prefix);
        const rows = (
          end === null ? from.all(prefix) : range.all(prefix, end)
        ) as { key: string; value: string }[];
        return rows.map((r) => ({ key: r.key, value: JSON.parse(r.value) }));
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
  // Prefixes are ranges by code point, whatever the database sorts by.
  await client.query(
    `CREATE INDEX IF NOT EXISTS ${t}_prefix ON ${t} (key COLLATE "C")`,
  );
  const query = async <R>(text: string, params: unknown[]) =>
    (await client.query(text, params)).rows as R[];

  /** Write `next` over the version read; false: another writer was first. */
  async function swap(
    k: string,
    was: { version: string } | undefined,
    next: string | undefined,
  ): Promise<boolean> {
    if (!was) {
      if (next === undefined) return true;
      return (
        (
          await query(
            `INSERT INTO ${t} (key, value, updated_at) VALUES ($1, $2, now()) ON CONFLICT (key) DO NOTHING RETURNING key`,
            [k, next],
          )
        ).length > 0
      );
    }
    return (
      (next === undefined
        ? await query(
            `DELETE FROM ${t} WHERE key = $1 AND xmin::text = $2 RETURNING key`,
            [k, was.version],
          )
        : await query(
            `UPDATE ${t} SET value = $3, updated_at = now() WHERE key = $1 AND xmin::text = $2 RETURNING key`,
            [k, was.version, next],
          )
      ).length > 0
    );
  }

  /** This process's updates of a key take turns, so they do not all try again for each other. */
  const lines = new Map<string, Promise<unknown>>();
  const inTurn = <T>(k: string, f: () => Promise<T>): Promise<T> => {
    const run = (lines.get(k) ?? Promise.resolve()).then(f);
    const settled = run
      .catch(() => undefined)
      .then(() => {
        if (lines.get(k) === settled) lines.delete(k);
      });
    lines.set(k, settled);
    return run;
  };

  return {
    get: async (k) =>
      parsed(
        (
          await query<{ value: string }>(
            `SELECT value FROM ${t} WHERE key = $1`,
            [k],
          )
        )[0]?.value,
      ),
    put: async (k, v) => {
      if (v === undefined)
        await client.query(`DELETE FROM ${t} WHERE key = $1`, [k]);
      else
        await client.query(
          `INSERT INTO ${t} (key, value, updated_at) VALUES ($1, $2, now()) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now()`,
          [k, JSON.stringify(v)],
        );
    },
    update: (k, fn) =>
      inTurn(k, async () => {
        // Each time round means that another writer's change went in.
        for (;;) {
          const [was] = await query<{ value: string; version: string }>(
            `SELECT value, xmin::text AS version FROM ${t} WHERE key = $1`,
            [k],
          );
          const next = changed(fn, was?.value);
          if (await swap(k, was, next)) return parsed(next);
        }
      }),
    list: async (prefix) => {
      const end = after(prefix);
      const rows = await query<{ key: string; value: string }>(
        `SELECT key, value FROM ${t} WHERE key COLLATE "C" >= $1${end === null ? "" : ` AND key COLLATE "C" < $2`} ORDER BY key COLLATE "C"`,
        end === null ? [prefix] : [prefix, end],
      );
      return rows.map((r) => ({ key: r.key, value: JSON.parse(r.value) }));
    },
  };
}
