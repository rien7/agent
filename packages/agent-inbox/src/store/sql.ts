/**
 * One SQL implementation of the store port for SQLite and Postgres: the
 * statements are portable (`?` placeholders, `ON CONFLICT` upserts, JSON as
 * text); the dialect only changes placeholders, locking and the DDL types.
 */

import type { SqlValue } from "@rien7/agent-index";
import type {
  Cursor,
  Delivery,
  Entry,
  ExternalRef,
  Member,
  Stream,
  StreamState,
  Wiped,
} from "../types.ts";
import type { InboxTx } from "./types.ts";

export type Exec = (
  sql: string,
  params?: SqlValue[],
) => Promise<Record<string, unknown>[]>;
export type Dialect = "sqlite" | "pg";

export function checkPrefix(prefix: string): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(prefix))
    throw new Error(`invalid prefix: ${prefix}`);
  return prefix;
}

export function schema(p: string, dialect: Dialect): string[] {
  // A rev may be a time in ms (`firstRev`): more than Postgres's INTEGER holds.
  const rev = dialect === "pg" ? "BIGINT" : "INTEGER";
  return [
    `CREATE TABLE IF NOT EXISTS ${p}stream (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT, parent TEXT, settle TEXT,
      members TEXT NOT NULL, bindings TEXT NOT NULL,
      seq INTEGER NOT NULL DEFAULT 0, last_at TEXT)`,
    `CREATE TABLE IF NOT EXISTS ${p}member (
      stream TEXT NOT NULL, member TEXT NOT NULL, PRIMARY KEY (stream, member))`,
    `CREATE INDEX IF NOT EXISTS ${p}member_by ON ${p}member (member)`,
    `CREATE TABLE IF NOT EXISTS ${p}binding (
      bridge TEXT NOT NULL, chat TEXT NOT NULL, thread TEXT NOT NULL, stream TEXT NOT NULL,
      PRIMARY KEY (bridge, chat, thread))`,
    `CREATE TABLE IF NOT EXISTS ${p}entry (
      stream TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL UNIQUE,
      author TEXT NOT NULL, author_id TEXT NOT NULL, at TEXT NOT NULL, kind TEXT NOT NULL,
      body TEXT NOT NULL, mentions TEXT, reply_to INTEGER, target INTEGER, key TEXT, via TEXT,
      wiped_at TEXT, wiped_hash TEXT, wake TEXT, rev ${rev} NOT NULL UNIQUE, PRIMARY KEY (stream, seq))`,
    `CREATE TABLE IF NOT EXISTS ${p}rev (id INTEGER PRIMARY KEY, rev ${rev} NOT NULL)`,
    `INSERT INTO ${p}rev (id, rev) VALUES (1, 0) ON CONFLICT (id) DO NOTHING`,
    `CREATE TABLE IF NOT EXISTS ${p}consumer (name TEXT PRIMARY KEY, rev ${rev} NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS ${p}entry_kept ON ${p}entry (rev) WHERE wiped_at IS NULL`,
    `CREATE INDEX IF NOT EXISTS ${p}entry_wiped ON ${p}entry (wiped_at) WHERE wiped_at IS NOT NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS ${p}entry_key ON ${p}entry (stream, key) WHERE key IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS ${p}entry_reply ON ${p}entry (stream, reply_to) WHERE reply_to IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS ${p}entry_target ON ${p}entry (stream, target) WHERE target IS NOT NULL`,
    `CREATE TABLE IF NOT EXISTS ${p}mark (
      name TEXT NOT NULL, stream TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (name, stream, seq))`,
    `CREATE TABLE IF NOT EXISTS ${p}external (
      bridge TEXT NOT NULL, chat TEXT NOT NULL, external_id TEXT NOT NULL,
      stream TEXT NOT NULL, seq INTEGER NOT NULL, n INTEGER NOT NULL,
      PRIMARY KEY (bridge, chat, external_id))`,
    `CREATE INDEX IF NOT EXISTS ${p}external_of ON ${p}external (stream, seq, n)`,
    `CREATE TABLE IF NOT EXISTS ${p}delivery (
      stream TEXT NOT NULL, seq INTEGER NOT NULL, bridge TEXT NOT NULL, chat TEXT NOT NULL,
      thread TEXT, state TEXT NOT NULL, external_ids TEXT NOT NULL, attempts INTEGER NOT NULL,
      next_at TEXT NOT NULL, reason TEXT, PRIMARY KEY (stream, seq, bridge, chat))`,
    `CREATE INDEX IF NOT EXISTS ${p}delivery_due ON ${p}delivery (state, next_at)`,
    `CREATE TABLE IF NOT EXISTS ${p}cursor (
      reader TEXT NOT NULL, stream TEXT NOT NULL, seen INTEGER NOT NULL,
      told INTEGER NOT NULL, done INTEGER NOT NULL, done_reason TEXT, done_answer TEXT, PRIMARY KEY (reader, stream))`,
  ];
}

/**
 * Databases from before bridges were called that: three tables have a
 * `channel` column and stored bindings a `channel` field. A backend runs
 * this before `schema`, in one transaction that holds the write lock:
 * `old` says whether there is something to do (a row: yes), then the
 * renames, then every stream's bindings through `renameBindings`.
 */
export function bridgeMigration(p: string, dialect: Dialect) {
  const tables = [`${p}binding`, `${p}external`, `${p}delivery`];
  return {
    old:
      dialect === "pg"
        ? `SELECT 1 AS x FROM pg_attribute WHERE attrelid = to_regclass('${p}binding') AND attname = 'channel' AND NOT attisdropped`
        : `SELECT 1 AS x FROM pragma_table_info('${p}binding') WHERE name = 'channel'`,
    renames: tables.map(
      (t) => `ALTER TABLE ${t} RENAME COLUMN channel TO bridge`,
    ),
    streams: `SELECT id, bindings FROM ${p}stream WHERE bindings <> '[]'`,
    update: `UPDATE ${p}stream SET bindings = ? WHERE id = ?`,
  };
}

/**
 * Databases from before entries kept the bridge they came through (`via`):
 * the column is added, and filled for what is there. An entry's first
 * outside id is where it came from when nothing was to be sent there: what
 * came in never went back. From the same time, a wait lasts until it is
 * answered or settled, so what was read before then is marked done: it does
 * not come back as waiting (a stream that settles by `done` still says for
 * itself). Runs like `bridgeMigration`, after it.
 */
export function viaMigration(p: string, dialect: Dialect) {
  const table = `${p}entry`;
  return {
    old:
      dialect === "pg"
        ? `SELECT 1 AS x WHERE to_regclass('${table}') IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('${table}') AND attname = 'via' AND NOT attisdropped)`
        : `SELECT 1 AS x FROM pragma_table_info('${table}') WHERE name = 'rev' AND NOT EXISTS (
            SELECT 1 FROM pragma_table_info('${table}') WHERE name = 'via')`,
    steps: [
      `ALTER TABLE ${table} ADD COLUMN via TEXT`,
      `UPDATE ${table} SET via = (
        SELECT x.bridge FROM ${p}external x
        WHERE x.stream = ${table}.stream AND x.seq = ${table}.seq AND x.n = 0 AND NOT EXISTS (
          SELECT 1 FROM ${p}delivery d
          WHERE d.stream = x.stream AND d.seq = x.seq AND d.bridge = x.bridge AND d.chat = x.chat))`,
      `ALTER TABLE ${p}cursor ADD COLUMN done_reason TEXT`,
      `ALTER TABLE ${p}cursor ADD COLUMN done_answer TEXT`,
      `UPDATE ${p}cursor SET done = seen WHERE done < seen AND stream IN (
        SELECT id FROM ${p}stream WHERE settle IS NULL OR settle <> 'done')`,
    ],
  };
}

/**
 * Databases from before entries could be wiped: the two columns are added.
 * Versions before it still open such a database. Runs like
 * `bridgeMigration`, after `viaMigration`.
 */
export function wipedMigration(p: string, dialect: Dialect) {
  const table = `${p}entry`;
  return {
    old:
      dialect === "pg"
        ? `SELECT 1 AS x WHERE to_regclass('${table}') IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('${table}') AND attname = 'wiped_at' AND NOT attisdropped)`
        : `SELECT 1 AS x FROM pragma_table_info('${table}') WHERE name = 'rev' AND NOT EXISTS (
            SELECT 1 FROM pragma_table_info('${table}') WHERE name = 'wiped_at')`,
    steps: [
      `ALTER TABLE ${table} ADD COLUMN wiped_at TEXT`,
      `ALTER TABLE ${table} ADD COLUMN wiped_hash TEXT`,
    ],
  };
}

/**
 * Databases from before entries could say how they wake (`Entry.wake`): the
 * column is added; what is there woke by who wrote it, and still does.
 * Versions before it still open such a database. Runs like
 * `bridgeMigration`, after `wipedMigration`.
 */
export function wakeMigration(p: string, dialect: Dialect) {
  const table = `${p}entry`;
  return {
    old:
      dialect === "pg"
        ? `SELECT 1 AS x WHERE to_regclass('${table}') IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('${table}') AND attname = 'wake' AND NOT attisdropped)`
        : `SELECT 1 AS x FROM pragma_table_info('${table}') WHERE name = 'rev' AND NOT EXISTS (
            SELECT 1 FROM pragma_table_info('${table}') WHERE name = 'wake')`,
    steps: [`ALTER TABLE ${table} ADD COLUMN wake TEXT`],
  };
}

/**
 * An unused record set to give `last` + 1 as its first rev; nothing in one
 * that is used. On Postgres a database from before revs were BIGINT is
 * widened then: it is empty, so that costs nothing.
 */
export function startAfter(p: string, dialect: Dialect, last: number) {
  if (last === 0) return [];
  return [
    ...(dialect === "pg"
      ? [`${p}entry`, `${p}rev`, `${p}consumer`].map(
          (t) => `ALTER TABLE ${t} ALTER COLUMN rev TYPE BIGINT`,
        )
      : []),
    `UPDATE ${p}rev SET rev = ${last} WHERE id = 1 AND rev = 0`,
  ];
}

/** Stored bindings (JSON) with `channel` renamed to `bridge`. */
export function renameBindings(text: string): string {
  const all = JSON.parse(text) as Record<string, unknown>[];
  return JSON.stringify(
    all.map(({ channel, ...rest }) =>
      channel === undefined ? rest : { bridge: channel, ...rest },
    ),
  );
}

const str = (v: unknown): string => String(v);
const num = (v: unknown): number => Number(v);
const opt = (v: unknown): string | undefined =>
  v === null || v === undefined ? undefined : String(v);
const json = <T>(v: unknown): T => JSON.parse(String(v)) as T;

function toStream(r: Record<string, unknown>): StreamState {
  const s: StreamState = {
    id: str(r.id),
    kind: str(r.kind),
    members: json<Member[]>(r.members),
    bindings: json(r.bindings),
    seq: num(r.seq),
    lastAt: opt(r.last_at) ?? null,
  };
  const title = opt(r.title);
  const parent = opt(r.parent);
  const settle = opt(r.settle);
  if (title !== undefined) s.title = title;
  if (parent !== undefined) s.parent = parent;
  if (settle === "read" || settle === "done") s.settle = settle;
  return s;
}

function toEntry(r: Record<string, unknown>): Entry {
  const e: Entry = {
    stream: str(r.stream),
    seq: num(r.seq),
    rev: num(r.rev),
    id: str(r.id),
    author: json(r.author),
    at: str(r.at),
    kind: str(r.kind) as Entry["kind"],
    body: json(r.body),
  };
  if (r.mentions !== null && r.mentions !== undefined)
    e.mentions = json(r.mentions);
  if (r.reply_to !== null && r.reply_to !== undefined)
    e.replyTo = num(r.reply_to);
  if (r.target !== null && r.target !== undefined) e.target = num(r.target);
  const key = opt(r.key);
  if (key !== undefined) e.key = key;
  const via = opt(r.via);
  if (via !== undefined) e.via = via;
  const wake = opt(r.wake);
  if (wake === "auto" || wake === "screen" || wake === "never") e.wake = wake;
  const at = opt(r.wiped_at);
  if (at !== undefined) e.wiped = { at, hash: opt(r.wiped_hash) ?? "" };
  return e;
}

function toDelivery(r: Record<string, unknown>): Delivery {
  const d: Delivery = {
    stream: str(r.stream),
    seq: num(r.seq),
    bridge: str(r.bridge),
    chat: str(r.chat),
    state: str(r.state) as Delivery["state"],
    externalIds: json(r.external_ids),
    attempts: num(r.attempts),
    nextAt: str(r.next_at),
  };
  const thread = opt(r.thread);
  const reason = opt(r.reason);
  if (thread !== undefined) d.thread = thread;
  if (reason !== undefined) d.reason = reason;
  return d;
}

const toExternal = (r: Record<string, unknown>): ExternalRef => ({
  bridge: str(r.bridge),
  chat: str(r.chat),
  externalId: str(r.external_id),
  stream: str(r.stream),
  seq: num(r.seq),
});

const WRITTEN =
  "stream, seq, id, author, author_id, at, kind, body, mentions, reply_to, target, key, via, wake, rev";
const ENTRY_COLS = `${WRITTEN}, wiped_at, wiped_hash`;

export function sqlTx(q: Exec, dialect: Dialect, p: string): InboxTx {
  const one = async (sql: string, params: SqlValue[]) =>
    (await q(sql, params))[0] ?? null;
  const streamSql = `SELECT id, kind, title, parent, settle, members, bindings, seq, last_at FROM ${p}stream WHERE id = ?`;
  return {
    async stream(id) {
      const r = await one(streamSql, [id]);
      return r ? toStream(r) : null;
    },
    async lock(id) {
      const r = await one(
        dialect === "pg" ? `${streamSql} FOR UPDATE` : streamSql,
        [id],
      );
      return r ? toStream(r) : null;
    },
    async saveStream(s: Stream) {
      await q(
        `INSERT INTO ${p}stream (id, kind, title, parent, settle, members, bindings, seq, last_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL)
         ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, title = excluded.title,
           parent = excluded.parent, settle = excluded.settle,
           members = excluded.members, bindings = excluded.bindings`,
        [
          s.id,
          s.kind,
          s.title ?? null,
          s.parent ?? null,
          s.settle ?? null,
          JSON.stringify(s.members),
          JSON.stringify(s.bindings),
        ],
      );
      await q(`DELETE FROM ${p}member WHERE stream = ?`, [s.id]);
      for (const m of s.members)
        await q(`INSERT INTO ${p}member (stream, member) VALUES (?, ?)`, [
          s.id,
          m.id,
        ]);
      await q(`DELETE FROM ${p}binding WHERE stream = ?`, [s.id]);
      for (const b of s.bindings)
        await q(
          `INSERT INTO ${p}binding (bridge, chat, thread, stream) VALUES (?, ?, ?, ?)`,
          [b.bridge, b.chat, b.thread ?? "", s.id],
        );
    },
    async bound(bridge, chat, thread) {
      const r = await one(
        `SELECT stream FROM ${p}binding WHERE bridge = ? AND chat = ? AND thread = ?`,
        [bridge, chat, thread ?? ""],
      );
      return r ? str(r.stream) : null;
    },
    async streamsOf(member) {
      const rows = await q(
        `SELECT stream FROM ${p}member WHERE member = ? ORDER BY stream`,
        [member],
      );
      return rows.map((r) => str(r.stream));
    },
    async boundTo(bridge) {
      const rows = await q(
        `SELECT DISTINCT stream FROM ${p}binding WHERE bridge = ? ORDER BY stream`,
        [bridge],
      );
      return rows.map((r) => str(r.stream));
    },
    async removeStream(id) {
      for (const t of [
        "entry",
        "external",
        "delivery",
        "cursor",
        "mark",
        "binding",
        "member",
      ])
        await q(`DELETE FROM ${p}${t} WHERE stream = ?`, [id]);
      await q(`DELETE FROM ${p}stream WHERE id = ?`, [id]);
    },
    async insert(e) {
      const st = await one(`SELECT seq FROM ${p}stream WHERE id = ?`, [
        e.stream,
      ]);
      if (!st) throw new Error(`no stream ${e.stream}`);
      if (e.seq !== num(st.seq) + 1) throw new Error("seq out of order");
      await q(
        `INSERT INTO ${p}entry (${WRITTEN}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          e.stream,
          e.seq,
          e.id,
          JSON.stringify(e.author),
          e.author.id,
          e.at,
          e.kind,
          JSON.stringify(e.body),
          e.mentions ? JSON.stringify(e.mentions) : null,
          e.replyTo ?? null,
          e.target ?? null,
          e.key ?? null,
          e.via ?? null,
          e.wake ?? null,
          e.rev,
        ],
      );
      await q(`UPDATE ${p}stream SET seq = ?, last_at = ? WHERE id = ?`, [
        e.seq,
        e.at,
        e.stream,
      ]);
    },
    async nextRev() {
      // The row lock (Postgres) or the write lock (SQLite) is held to commit.
      await q(`UPDATE ${p}rev SET rev = rev + 1 WHERE id = 1`);
      const r = await one(`SELECT rev FROM ${p}rev WHERE id = 1`, []);
      return r ? num(r.rev) : 1;
    },
    async changes(after, limit) {
      const rows = await q(
        `SELECT ${ENTRY_COLS} FROM ${p}entry WHERE rev > ? ORDER BY rev LIMIT ?`,
        [after, limit],
      );
      return rows.map(toEntry);
    },
    async head() {
      const r = await one(`SELECT rev FROM ${p}rev WHERE id = 1`, []);
      return r ? num(r.rev) : 0;
    },
    async holdLog() {
      // As `nextRev` holds it; SQLite's write lock is held already.
      if (dialect === "pg")
        await q(`SELECT rev FROM ${p}rev WHERE id = 1 FOR UPDATE`);
    },
    async kept(after, limit) {
      const rows = await q(
        `SELECT ${ENTRY_COLS} FROM ${p}entry WHERE wiped_at IS NULL AND rev > ? ORDER BY rev LIMIT ?`,
        [after, limit],
      );
      return rows.map(toEntry);
    },
    async wipe(stream, seq, wiped: Wiped) {
      await q(
        `UPDATE ${p}entry SET body = ?, wiped_at = ?, wiped_hash = ? WHERE stream = ? AND seq = ?`,
        [JSON.stringify({ text: "" }), wiped.at, wiped.hash, stream, seq],
      );
    },
    async purge(wipedBefore) {
      const rows = await q(
        `SELECT stream, seq, reply_to, target FROM ${p}entry e WHERE wiped_at < ? AND NOT EXISTS (
          SELECT 1 FROM ${p}entry x WHERE x.stream = e.stream AND x.target = e.seq AND x.wiped_at IS NULL)`,
        [wipedBefore],
      );
      for (const r of rows)
        for (const t of ["entry", "external", "delivery"])
          await q(`DELETE FROM ${p}${t} WHERE stream = ? AND seq = ?`, [
            str(r.stream),
            num(r.seq),
          ]);
      return rows.map((r) => ({
        stream: str(r.stream),
        seq: num(r.seq),
        ...(r.reply_to === null ? {} : { replyTo: num(r.reply_to) }),
        ...(r.target === null ? {} : { target: num(r.target) }),
      }));
    },
    async entries(stream, qy) {
      const params: SqlValue[] = [stream, qy.after ?? 0];
      let where = "stream = ? AND seq > ?";
      if (qy.before !== undefined) {
        where += " AND seq < ?";
        params.push(qy.before);
      }
      params.push(qy.limit);
      const rows = await q(
        `SELECT ${ENTRY_COLS} FROM ${p}entry WHERE ${where} ORDER BY seq ${qy.desc ? "DESC" : "ASC"} LIMIT ?`,
        params,
      );
      return rows.map(toEntry);
    },
    async entry(stream, seq) {
      const r = await one(
        `SELECT ${ENTRY_COLS} FROM ${p}entry WHERE stream = ? AND seq = ?`,
        [stream, seq],
      );
      return r ? toEntry(r) : null;
    },
    async byId(id) {
      const r = await one(`SELECT ${ENTRY_COLS} FROM ${p}entry WHERE id = ?`, [
        id,
      ]);
      return r ? toEntry(r) : null;
    },
    async byKey(stream, key) {
      const r = await one(
        `SELECT ${ENTRY_COLS} FROM ${p}entry WHERE stream = ? AND key = ?`,
        [stream, key],
      );
      return r ? toEntry(r) : null;
    },
    async about(stream, seq) {
      // One query for each index; an entry that does both comes once.
      const found = new Map<number, Entry>();
      for (const column of ["reply_to", "target"])
        for (const r of await q(
          `SELECT ${ENTRY_COLS} FROM ${p}entry WHERE stream = ? AND ${column} = ?`,
          [stream, seq],
        ))
          found.set(num(r.seq), toEntry(r));
      return [...found.values()].sort((a, b) => a.seq - b.seq);
    },
    async count(stream, after, notAuthor) {
      const r = await one(
        `SELECT COUNT(*) AS n FROM ${p}entry WHERE stream = ? AND seq > ? AND author_id <> ?`,
        [stream, after, notAuthor],
      );
      return r ? num(r.n) : 0;
    },
    async external(bridge, chat, externalId) {
      const r = await one(
        `SELECT bridge, chat, external_id, stream, seq FROM ${p}external WHERE bridge = ? AND chat = ? AND external_id = ?`,
        [bridge, chat, externalId],
      );
      return r ? toExternal(r) : null;
    },
    async addExternal(r: ExternalRef) {
      await q(
        `INSERT INTO ${p}external (bridge, chat, external_id, stream, seq, n)
         VALUES (?, ?, ?, ?, ?, (SELECT COUNT(*) FROM ${p}external WHERE stream = ? AND seq = ?))`,
        [r.bridge, r.chat, r.externalId, r.stream, r.seq, r.stream, r.seq],
      );
    },
    async externalsOf(stream, seq) {
      const rows = await q(
        `SELECT bridge, chat, external_id, stream, seq FROM ${p}external WHERE stream = ? AND seq = ? ORDER BY n`,
        [stream, seq],
      );
      return rows.map(toExternal);
    },
    async pendingBefore(stream, bridge, chat, seq) {
      const r = await one(
        `SELECT 1 AS x FROM ${p}delivery WHERE state = 'pending' AND stream = ? AND bridge = ? AND chat = ? AND seq < ? LIMIT 1`,
        [stream, bridge, chat, seq],
      );
      return r !== null;
    },
    async addDelivery(d) {
      await q(
        `INSERT INTO ${p}delivery (stream, seq, bridge, chat, thread, state, external_ids, attempts, next_at, reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          d.stream,
          d.seq,
          d.bridge,
          d.chat,
          d.thread ?? null,
          d.state,
          JSON.stringify(d.externalIds),
          d.attempts,
          d.nextAt,
          d.reason ?? null,
        ],
      );
    },
    async saveDelivery(d) {
      await q(
        `UPDATE ${p}delivery SET state = ?, external_ids = ?, attempts = ?, next_at = ?, reason = ?
         WHERE stream = ? AND seq = ? AND bridge = ? AND chat = ?`,
        [
          d.state,
          JSON.stringify(d.externalIds),
          d.attempts,
          d.nextAt,
          d.reason ?? null,
          d.stream,
          d.seq,
          d.bridge,
          d.chat,
        ],
      );
    },
    async due(now, limit, bridges) {
      if (bridges?.length === 0) return [];
      const only = bridges
        ? ` AND bridge IN (${bridges.map(() => "?").join(", ")})`
        : "";
      const rows = await q(
        `SELECT * FROM ${p}delivery WHERE state = 'pending' AND next_at <= ?${only} ORDER BY next_at, seq LIMIT ?`,
        [now, ...(bridges ?? []), limit],
      );
      return rows.map(toDelivery);
    },
    async deliveries(stream, seq) {
      const rows = await q(
        `SELECT * FROM ${p}delivery WHERE stream = ? AND seq = ? ORDER BY bridge, chat`,
        [stream, seq],
      );
      return rows.map(toDelivery);
    },
    async lastBy(stream, author) {
      const r = await one(
        `SELECT seq FROM ${p}entry WHERE stream = ? AND author_id = ? AND kind = 'message' ORDER BY seq DESC LIMIT 1`,
        [stream, author],
      );
      return r ? num(r.seq) : 0;
    },
    async cursor(reader, stream) {
      const r = await one(
        `SELECT reader, stream, seen, told, done, done_reason, done_answer FROM ${p}cursor WHERE reader = ? AND stream = ?`,
        [reader, stream],
      );
      if (!r) return null;
      const c: Cursor = {
        reader: str(r.reader),
        stream: str(r.stream),
        seen: num(r.seen),
        told: num(r.told),
        done: num(r.done),
      };
      const reason = opt(r.done_reason);
      const answer = opt(r.done_answer);
      if (reason === "no_reply" || reason === "answered") c.doneReason = reason;
      if (answer !== undefined) c.doneAnswer = answer;
      return c;
    },
    async saveCursor(c: Cursor) {
      await q(
        `INSERT INTO ${p}cursor (reader, stream, seen, told, done, done_reason, done_answer) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (reader, stream) DO UPDATE SET seen = excluded.seen, told = excluded.told, done = excluded.done,
           done_reason = excluded.done_reason, done_answer = excluded.done_answer`,
        [
          c.reader,
          c.stream,
          c.seen,
          c.told,
          c.done,
          c.doneReason ?? null,
          c.doneAnswer ?? null,
        ],
      );
    },
    async position(name) {
      const r = await one(`SELECT rev FROM ${p}consumer WHERE name = ?`, [
        name,
      ]);
      return r ? num(r.rev) : null;
    },
    async savePosition(name, rev) {
      await q(
        `INSERT INTO ${p}consumer (name, rev) VALUES (?, ?)
         ON CONFLICT (name) DO UPDATE SET rev = ${
           dialect === "pg" ? "GREATEST" : "MAX"
         }(${p}consumer.rev, excluded.rev)`,
        [name, rev],
      );
    },
    async removePosition(name) {
      await q(`DELETE FROM ${p}consumer WHERE name = ?`, [name]);
    },
    async positions(prefix) {
      const rows = await q(
        `SELECT name FROM ${p}consumer WHERE substr(name, 1, ${prefix.length}) = ? ORDER BY name`,
        [prefix],
      );
      return rows.map((r) => str(r.name));
    },
    async mark(name, stream, seq, on) {
      await q(
        on
          ? `INSERT INTO ${p}mark (name, stream, seq) VALUES (?, ?, ?) ON CONFLICT (name, stream, seq) DO NOTHING`
          : `DELETE FROM ${p}mark WHERE name = ? AND stream = ? AND seq = ?`,
        [name, stream, seq],
      );
    },
    async marked(name) {
      const rows = await q(
        `SELECT stream, seq FROM ${p}mark WHERE name = ? ORDER BY stream, seq`,
        [name],
      );
      return rows.map((r) => ({ stream: str(r.stream), seq: num(r.seq) }));
    },
  };
}
