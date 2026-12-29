/**
 * Postgres store over an injected client (PGlite, node-postgres via
 * `fromNodePg`, Bun.sql via `fromBunSql`; see `@rien7/agent/index/pg`).
 * Every capability; `commit` is one transaction.
 *
 * Writers of one space are serialised by locking that space's sequence row
 * first, so compare-and-swap holds across processes and connections under
 * the default READ COMMITTED isolation. `changes` reads documents and the
 * sequence in one statement, hence one snapshot. Several agents share a
 * database by `space`; several deployments share one by `prefix`.
 */

import type { PgClient, PgQueryable } from "@rien7/agent-index/pg";
import type { Attribution, LineMeta } from "../core/lineage.ts";
import { writtenAt } from "../core/time.ts";
import { memoryDefaults } from "../defaults.ts";
import type {
  CommitResult,
  DocInfo,
  MemoryStore,
  Revision,
  SearchHit,
  WriteOp,
  WriteResult,
} from "./types.ts";

export interface PgStoreOptions {
  client: PgClient;
  /** Namespace inside the database (one per agent). */
  space: string;
  /** Table name prefix. Letters, digits and `_` only. Default: memoryDefaults.pgStore.prefix. */
  prefix?: string;
  clock?: () => Date;
}

interface DocRow {
  key: string;
  version: number;
  updated_at: string;
  deleted: boolean;
  content: string;
}

const info = (r: DocRow): DocInfo => ({
  key: r.key,
  version: Number(r.version),
  updatedAt: r.updated_at,
  deleted: r.deleted,
  size: r.deleted ? 0 : r.content.length,
});

const DOC_COLS = "key, version, updated_at, deleted, content";

export async function createPgStore({
  client,
  space,
  prefix = memoryDefaults.pgStore.prefix,
  clock = () => new Date(),
}: PgStoreOptions): Promise<MemoryStore> {
  if (!/^[a-z_][a-z0-9_]*$/i.test(prefix))
    throw new Error(`invalid prefix: ${prefix}`);
  const t = {
    doc: `${prefix}doc`,
    rev: `${prefix}revision`,
    seq: `${prefix}seq`,
    meta: `${prefix}line_meta`,
    state: `${prefix}state`,
    cleared: `${prefix}cleared`,
  };
  await client.transaction(async (tx) => {
    await tx.query(`CREATE TABLE IF NOT EXISTS ${t.doc} (
      space TEXT NOT NULL, key TEXT COLLATE "C" NOT NULL, version INTEGER NOT NULL, updated_at TEXT NOT NULL,
      deleted BOOLEAN NOT NULL, content TEXT NOT NULL, seq INTEGER NOT NULL,
      PRIMARY KEY (space, key))`);
    await tx.query(
      `CREATE INDEX IF NOT EXISTS ${t.doc}_seq ON ${t.doc} (space, seq)`,
    );
    await tx.query(`CREATE TABLE IF NOT EXISTS ${t.rev} (
      space TEXT NOT NULL, key TEXT COLLATE "C" NOT NULL, version INTEGER NOT NULL, at TEXT NOT NULL,
      attribution TEXT NOT NULL, content TEXT,
      PRIMARY KEY (space, key, version))`);
    await tx.query(
      `CREATE TABLE IF NOT EXISTS ${t.seq} (space TEXT PRIMARY KEY, seq INTEGER NOT NULL)`,
    );
    await tx.query(`CREATE TABLE IF NOT EXISTS ${t.meta} (
      space TEXT NOT NULL, line_id TEXT COLLATE "C" NOT NULL, meta TEXT NOT NULL,
      PRIMARY KEY (space, line_id))`);
    await tx.query(`CREATE TABLE IF NOT EXISTS ${t.state} (
      space TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY (space, name))`);
    await tx.query(
      `CREATE TABLE IF NOT EXISTS ${t.cleared} (space TEXT PRIMARY KEY, version INTEGER NOT NULL)`,
    );
  });

  const rows = async <T>(db: PgQueryable, sql: string, params: unknown[]) =>
    (await db.query(sql, params)).rows as T[];
  const row = async (db: PgQueryable, key: string) =>
    (
      await rows<DocRow>(
        db,
        `SELECT ${DOC_COLS} FROM ${t.doc} WHERE space = $1 AND key = $2`,
        [space, key],
      )
    )[0] ?? null;

  /** The highest version of what was cleared. */
  const floor = async (tx: PgQueryable) =>
    Number(
      (
        await rows<{ version: number }>(
          tx,
          `SELECT version FROM ${t.cleared} WHERE space = $1`,
          [space],
        )
      )[0]?.version ?? 0,
    );

  /** Lock the space's writers and return the current sequence. */
  const lock = async (tx: PgQueryable) =>
    Number(
      (
        await rows<{ seq: number }>(
          tx,
          `INSERT INTO ${t.seq} (space, seq) VALUES ($1, 0)
           ON CONFLICT (space) DO UPDATE SET seq = ${t.seq}.seq RETURNING seq`,
          [space],
        )
      )[0]?.seq ?? 0,
    );

  const check = async (
    tx: PgQueryable,
    op: WriteOp,
  ): Promise<{ bad: WriteResult | null; cur: DocRow | null }> => {
    const cur = await row(tx, op.key);
    if (op.base !== (cur ? Number(cur.version) : 0))
      return {
        bad: { ok: false, reason: "conflict", current: cur ? info(cur) : null },
        cur,
      };
    if (writtenAt(op.at, clock()) === null)
      return {
        bad: {
          ok: false,
          reason: "rejected",
          detail: `invalid time ${op.at} for ${op.key}`,
        },
        cur,
      };
    if (op.content === null && (!cur || cur.deleted))
      return {
        bad: {
          ok: false,
          reason: "rejected",
          detail: `nothing to delete at ${op.key}`,
        },
        cur,
      };
    return { bad: null, cur };
  };

  const apply = async (
    tx: PgQueryable,
    op: WriteOp,
    cur: DocRow | null,
    seq: number,
  ): Promise<DocInfo> => {
    const version = (cur ? Number(cur.version) : await floor(tx)) + 1;
    const at = writtenAt(op.at, clock()) as string;
    await tx.query(`UPDATE ${t.seq} SET seq = $2 WHERE space = $1`, [
      space,
      seq,
    ]);
    await tx.query(
      `INSERT INTO ${t.doc} (space, key, version, updated_at, deleted, content, seq) VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (space, key) DO UPDATE SET version = excluded.version, updated_at = excluded.updated_at,
       deleted = excluded.deleted, content = excluded.content, seq = excluded.seq`,
      [space, op.key, version, at, op.content === null, op.content ?? "", seq],
    );
    await tx.query(
      `INSERT INTO ${t.rev} (space, key, version, at, attribution, content) VALUES ($1, $2, $3, $4, $5, $6)`,
      [space, op.key, version, at, JSON.stringify(op.attribution), op.content],
    );
    return {
      key: op.key,
      version,
      updatedAt: at,
      deleted: op.content === null,
      size: op.content?.length ?? 0,
    };
  };

  /** `seq`: the sequence it moves to, for metadata alone moves the revision too. */
  const saveMeta = async (
    tx: PgQueryable,
    all: readonly LineMeta[],
    seq: number,
  ) => {
    await tx.query(`UPDATE ${t.seq} SET seq = $2 WHERE space = $1`, [
      space,
      seq,
    ]);
    await tx.query(`DELETE FROM ${t.meta} WHERE space = $1`, [space]);
    if (all.length === 0) return;
    await tx.query(
      `INSERT INTO ${t.meta} (space, line_id, meta)
       SELECT $1, x.id, x.meta FROM jsonb_to_recordset($2::text::jsonb) AS x(id text, meta text)`,
      [
        space,
        JSON.stringify(
          all.map((m) => ({ id: m.lineId, meta: JSON.stringify(m) })),
        ),
      ],
    );
  };

  return {
    id: `pg:${space}`,
    async list() {
      return (
        await rows<DocRow>(
          client,
          `SELECT ${DOC_COLS} FROM ${t.doc} WHERE space = $1 ORDER BY key`,
          [space],
        )
      ).map(info);
    },
    async read(key) {
      const r = await row(client, key);
      return r ? { ...info(r), content: r.deleted ? "" : r.content } : null;
    },
    async write(op) {
      return client.transaction(async (tx): Promise<WriteResult> => {
        const seq = await lock(tx);
        const { bad, cur } = await check(tx, op);
        return bad ?? { ok: true, doc: await apply(tx, op, cur, seq + 1) };
      });
    },
    async revision() {
      const r = await rows<{ seq: number }>(
        client,
        `SELECT seq FROM ${t.seq} WHERE space = $1`,
        [space],
      );
      return String(Number(r[0]?.seq ?? 0));
    },
    async commit(ops, meta, options): Promise<CommitResult> {
      const keys = new Set(ops.map((o) => o.key));
      if (keys.size !== ops.length)
        return { ok: false, reason: "rejected", detail: "duplicate key" };
      return client.transaction(async (tx): Promise<CommitResult> => {
        let seq = await lock(tx);
        if (options?.revision !== undefined && options.revision !== String(seq))
          return { ok: false, reason: "stale" };
        const curs: (DocRow | null)[] = [];
        for (const op of ops) {
          const { bad, cur } = await check(tx, op);
          if (bad && !bad.ok) {
            return bad.reason === "conflict"
              ? {
                  ok: false,
                  reason: "conflict",
                  key: op.key,
                  current: bad.current,
                }
              : { ok: false, reason: "rejected", detail: bad.detail };
          }
          curs.push(cur);
        }
        const docs: DocInfo[] = [];
        for (const [i, op] of ops.entries())
          docs.push(await apply(tx, op, curs[i] ?? null, ++seq));
        if (meta) await saveMeta(tx, meta, ++seq);
        return { ok: true, docs };
      });
    },
    async clear() {
      await client.transaction(async (tx) => {
        const seq = await lock(tx);
        await tx.query(
          `INSERT INTO ${t.cleared} (space, version)
           SELECT $1::text, coalesce(max(version), 0) FROM ${t.doc} WHERE space = $1::text
           ON CONFLICT (space) DO UPDATE SET version = greatest(${t.cleared}.version, excluded.version)`,
          [space],
        );
        for (const table of [t.doc, t.rev, t.meta, t.state])
          await tx.query(`DELETE FROM ${table} WHERE space = $1`, [space]);
        await tx.query(`UPDATE ${t.seq} SET seq = $2 WHERE space = $1`, [
          space,
          seq + 1,
        ]);
      });
    },
    async history(key, { limit }) {
      return (
        await rows<{
          key: string;
          version: number;
          at: string;
          attribution: string;
          content: string | null;
        }>(
          client,
          `SELECT key, version, at, attribution, content FROM ${t.rev}
           WHERE space = $1 AND key = $2 ORDER BY version DESC LIMIT $3`,
          [space, key, limit],
        )
      ).map(
        (r): Revision => ({
          key: r.key,
          version: Number(r.version),
          at: r.at,
          attribution: JSON.parse(r.attribution) as Attribution,
          content: r.content,
        }),
      );
    },
    async changes(cursor) {
      const after = cursor === null ? 0 : Number(cursor);
      const rs = await rows<
        { now: number } & { [K in keyof DocRow]: DocRow[K] | null }
      >(
        client,
        `SELECT s.now, d.key, d.version, d.updated_at, d.deleted, d.content
         FROM (SELECT coalesce(max(seq), 0) AS now FROM ${t.seq} WHERE space = $1) s
         LEFT JOIN ${t.doc} d ON d.space = $1 AND d.seq > $2
         ORDER BY d.seq`,
        [space, after],
      );
      return {
        changes: rs.filter((r) => r.key !== null).map((r) => info(r as DocRow)),
        cursor: String(Number(rs[0]?.now ?? 0)),
      };
    },
    async search(text, { limit }) {
      const needle = text.toLowerCase();
      const hits: SearchHit[] = [];
      for (const r of await rows<DocRow>(
        client,
        `SELECT ${DOC_COLS} FROM ${t.doc} WHERE space = $1 AND NOT deleted ORDER BY key`,
        [space],
      )) {
        r.content.split("\n").forEach((line, i) => {
          if (line.toLowerCase().includes(needle))
            hits.push({ key: r.key, line: i, text: line });
        });
      }
      return hits.slice(0, limit);
    },
    meta: {
      async load() {
        return (
          await rows<{ meta: string }>(
            client,
            `SELECT meta FROM ${t.meta} WHERE space = $1 ORDER BY line_id`,
            [space],
          )
        ).map((r) => JSON.parse(r.meta) as LineMeta);
      },
      async save(all) {
        await client.transaction(async (tx) =>
          saveMeta(tx, all, (await lock(tx)) + 1),
        );
      },
    },
    state: {
      async get(name) {
        const r = (
          await rows<{ value: string }>(
            client,
            `SELECT value FROM ${t.state} WHERE space = $1 AND name = $2`,
            [space, name],
          )
        )[0];
        return r ? JSON.parse(r.value) : undefined;
      },
      async set(name, value) {
        await client.query(
          `INSERT INTO ${t.state} (space, name, value) VALUES ($1, $2, $3)
           ON CONFLICT (space, name) DO UPDATE SET value = excluded.value`,
          [space, name, JSON.stringify(value)],
        );
      },
    },
  };
}
