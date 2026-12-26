/**
 * Postgres index over an injected client (PGlite, node-postgres, Bun.sql).
 *
 * Matching is `LIKE '%term%'` on the normalised text, so it is the same
 * substring rule as every other backend and needs no extension. With
 * `trigram: true` the `pg_trgm` extension is created and a GIN trigram index
 * makes those LIKEs indexed. Ranking is the in-memory index's (term
 * occurrences over √length), computed in SQL, so both rank identically.
 *
 * Several indexes can share one database through `prefix`.
 */

import { indexDefaults } from "./defaults.ts";
import { likeEscape, type PgClient, type PgQueryable } from "./pg-client.ts";
import { type AttrValue, type Hit, type SearchIndex, terms } from "./types.ts";

export interface PgIndexOptions {
  client: PgClient;
  /** Table name prefix. Letters, digits and `_` only. Default: indexDefaults.pg.prefix. */
  prefix?: string;
  /** Create `pg_trgm` and a GIN index on the text (needs the extension to be installable). */
  trigram?: boolean;
  /** Default: `pg:<prefix>`. */
  id?: string;
}

const norm = (s: string) => s.normalize("NFKC").toLowerCase();

export async function createPgIndex(
  options: PgIndexOptions,
): Promise<SearchIndex> {
  const { client } = options;
  const p = options.prefix ?? indexDefaults.pg.prefix;
  if (!/^[a-z_][a-z0-9_]*$/i.test(p)) throw new Error(`invalid prefix: ${p}`);
  const doc = `${p}doc`;
  const chunk = `${p}chunk`;
  const state = `${p}state`;

  await client.transaction(async (tx) => {
    await tx.query(`CREATE TABLE IF NOT EXISTS ${doc} (
      source TEXT COLLATE "C" NOT NULL, key TEXT COLLATE "C" NOT NULL, version JSONB,
      PRIMARY KEY (source, key))`);
    await tx.query(`CREATE TABLE IF NOT EXISTS ${chunk} (
      source TEXT COLLATE "C" NOT NULL, key TEXT COLLATE "C" NOT NULL, chunk_id TEXT NOT NULL, ord INTEGER NOT NULL,
      text TEXT NOT NULL, norm TEXT NOT NULL, at TEXT COLLATE "C", attrs JSONB,
      PRIMARY KEY (source, key, chunk_id))`);
    await tx.query(
      `CREATE TABLE IF NOT EXISTS ${state} (source TEXT PRIMARY KEY, value TEXT NOT NULL)`,
    );
    if (options.trigram) {
      await tx.query("CREATE EXTENSION IF NOT EXISTS pg_trgm");
      await tx.query(
        `CREATE INDEX IF NOT EXISTS ${chunk}_trgm ON ${chunk} USING gin (norm gin_trgm_ops)`,
      );
    }
  });

  const drop = (tx: PgQueryable, source: string, keys: readonly string[]) =>
    tx.query(
      `DELETE FROM ${chunk} WHERE source = $1 AND key = ANY (SELECT jsonb_array_elements_text($2::text::jsonb))`,
      [source, JSON.stringify(keys)],
    );

  return {
    id: options.id ?? `pg:${p}`,
    async upsert(docs) {
      if (docs.length === 0) return;
      await client.transaction(async (tx) => {
        for (const d of docs) {
          // Locks the document row, so concurrent upserts of one document serialise.
          await tx.query(
            `INSERT INTO ${doc} (source, key, version) VALUES ($1, $2, $3::text::jsonb)
             ON CONFLICT (source, key) DO UPDATE SET version = excluded.version`,
            [d.source, d.key, JSON.stringify(d.version ?? null)],
          );
          await drop(tx, d.source, [d.key]);
          if (d.chunks.length === 0) continue;
          const rows = d.chunks.map((c, ord) => ({
            id: c.id,
            ord,
            text: c.text,
            norm: norm(c.text),
            at: c.at ?? null,
            attrs: c.attrs ?? null,
          }));
          await tx.query(
            `INSERT INTO ${chunk} (source, key, chunk_id, ord, text, norm, at, attrs)
             SELECT $1, $2, x.id, x.ord, x.text, x.norm, x.at, x.attrs
             FROM jsonb_to_recordset($3::text::jsonb) AS x(id text, ord integer, text text, norm text, at text, attrs jsonb)`,
            [d.source, d.key, JSON.stringify(rows)],
          );
        }
      });
    },
    async remove(source, keys) {
      if (keys.length === 0) return;
      await client.transaction(async (tx) => {
        await drop(tx, source, keys);
        await tx.query(
          `DELETE FROM ${doc} WHERE source = $1 AND key = ANY (SELECT jsonb_array_elements_text($2::text::jsonb))`,
          [source, JSON.stringify(keys)],
        );
      });
    },
    async search(query) {
      const ts = terms(query.text);
      if (ts.length === 0) return [];
      const params: unknown[] = [];
      const bind = (v: unknown) => {
        params.push(v);
        return `$${params.length}`;
      };
      const where: string[] = [];
      const counts: string[] = [];
      for (const t of ts) {
        where.push(`c.norm LIKE ${bind(`%${likeEscape(t)}%`)}`);
        const tp = bind(t);
        counts.push(
          `(length(c.norm) - length(replace(c.norm, ${tp}, ''))) / length(${tp})::float8`,
        );
      }
      if (query.sources)
        where.push(
          `c.source = ANY (SELECT jsonb_array_elements_text(${bind(JSON.stringify(query.sources))}::text::jsonb))`,
        );
      if (query.keys)
        where.push(
          `c.key = ANY (SELECT jsonb_array_elements_text(${bind(JSON.stringify(query.keys))}::text::jsonb))`,
        );
      for (const [k, v] of Object.entries(query.attrs ?? {})) {
        where.push(
          v === null
            ? `(c.attrs -> ${bind(k)} IS NULL OR c.attrs -> ${bind(k)} = 'null'::jsonb)`
            : `c.attrs -> ${bind(k)} = ${bind(JSON.stringify(v))}::text::jsonb`,
        );
      }
      if (query.since !== undefined) where.push(`c.at >= ${bind(query.since)}`);
      if (query.until !== undefined) where.push(`c.at <= ${bind(query.until)}`);
      if (query.since !== undefined || query.until !== undefined)
        where.push("c.at IS NOT NULL");
      const score = `(${counts.join(" + ")}) / sqrt(greatest(1, length(c.norm)))`;
      const order =
        query.sort === "time"
          ? "c.at IS NULL, c.at DESC, score DESC, c.source, c.key, c.ord"
          : "score DESC, c.at IS NULL, c.at DESC, c.source, c.key, c.ord";
      const { rows } = await client.query(
        `SELECT c.source, c.key, c.chunk_id, c.text, c.at, c.attrs::text AS attrs, ${score} AS score
         FROM ${chunk} c WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ${bind(query.limit)}`,
        params,
      );
      return (
        rows as {
          source: string;
          key: string;
          chunk_id: string;
          text: string;
          at: string | null;
          attrs: string | null;
          score: number | string;
        }[]
      ).map((r) => {
        const hit: Hit = {
          source: r.source,
          key: r.key,
          chunkId: r.chunk_id,
          text: r.text,
          score: Number(r.score),
        };
        if (r.at !== null) hit.at = r.at;
        if (r.attrs !== null && r.attrs !== "null")
          hit.attrs = JSON.parse(r.attrs) as Record<string, AttrValue>;
        return hit;
      });
    },
    async versions(source) {
      const { rows } = await client.query(
        `SELECT key, version::text AS version FROM ${doc} WHERE source = $1`,
        [source],
      );
      return new Map(
        (rows as { key: string; version: string | null }[]).map((r) => [
          r.key,
          r.version === null
            ? null
            : (JSON.parse(r.version) as number | string | null),
        ]),
      );
    },
    state: {
      async get(source) {
        const { rows } = await client.query(
          `SELECT value FROM ${state} WHERE source = $1`,
          [source],
        );
        const r = rows[0] as { value: string } | undefined;
        return r ? JSON.parse(r.value) : undefined;
      },
      async set(source, value) {
        await client.query(
          `INSERT INTO ${state} (source, value) VALUES ($1, $2)
           ON CONFLICT (source) DO UPDATE SET value = excluded.value`,
          [source, JSON.stringify(value ?? null)],
        );
      },
    },
    async clear(source) {
      await client.transaction(async (tx) => {
        for (const t of [chunk, doc, state])
          await tx.query(`DELETE FROM ${t} WHERE source = $1`, [source]);
      });
    },
  };
}
