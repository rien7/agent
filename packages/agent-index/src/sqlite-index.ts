/**
 * SQLite FTS5 index over an injected connection (bun:sqlite or node:sqlite).
 *
 * The trigram tokenizer matches substrings, which is what CJK text needs
 * (no word boundaries). Terms shorter than three characters cannot use the
 * trigram index and fall back to `instr` on the normalised text, so matching
 * stays identical to the in-memory index. Ranking is BM25 when at least one
 * term used the index.
 *
 * Every call waits for the connection's queue (`sqlQueue`), so the index can
 * share a connection with other stores.
 */

import { indexDefaults } from "./defaults.ts";
import {
  type SqlDatabase,
  type SqlValue,
  sqlQueue,
  sqlSetup,
  sqlTransaction,
} from "./sql.ts";
import { type AttrValue, type Hit, type SearchIndex, terms } from "./types.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS idx_doc (
  source TEXT NOT NULL, key TEXT NOT NULL, version TEXT,
  PRIMARY KEY (source, key)
);
CREATE TABLE IF NOT EXISTS idx_chunk (
  rid INTEGER PRIMARY KEY, source TEXT NOT NULL, key TEXT NOT NULL, chunk_id TEXT NOT NULL,
  text TEXT NOT NULL, norm TEXT NOT NULL, at TEXT, attrs TEXT
);
CREATE INDEX IF NOT EXISTS idx_chunk_doc ON idx_chunk (source, key);
CREATE VIRTUAL TABLE IF NOT EXISTS idx_fts USING fts5(norm, tokenize = 'trigram');
CREATE TABLE IF NOT EXISTS idx_state (source TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

const norm = (s: string) => s.normalize("NFKC").toLowerCase();
const quote = (t: string) => `"${t.replaceAll('"', '""')}"`;

export function createSqliteIndex({
  db,
  id,
}: {
  db: SqlDatabase;
  /** Default: indexDefaults.sqlite.id. */
  id?: string;
}): SearchIndex {
  sqlSetup(db, () => {
    // Other processes may hold the write lock for a moment: wait, do not fail.
    db.exec(`PRAGMA busy_timeout = ${indexDefaults.sqlite.busyTimeoutMs}`);
    db.exec(SCHEMA);
  });
  const q = {
    docPut: db.prepare(
      "INSERT INTO idx_doc (source, key, version) VALUES (?, ?, ?) ON CONFLICT (source, key) DO UPDATE SET version = excluded.version",
    ),
    docDel: db.prepare("DELETE FROM idx_doc WHERE source = ? AND key = ?"),
    chunkRids: db.prepare(
      "SELECT rid FROM idx_chunk WHERE source = ? AND key = ?",
    ),
    chunkDel: db.prepare("DELETE FROM idx_chunk WHERE source = ? AND key = ?"),
    ftsDel: db.prepare("DELETE FROM idx_fts WHERE rowid = ?"),
    chunkPut: db.prepare(
      "INSERT INTO idx_chunk (source, key, chunk_id, text, norm, at, attrs) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING rid",
    ),
    ftsPut: db.prepare("INSERT INTO idx_fts (rowid, norm) VALUES (?, ?)"),
    versions: db.prepare("SELECT key, version FROM idx_doc WHERE source = ?"),
    stateGet: db.prepare("SELECT value FROM idx_state WHERE source = ?"),
    stateSet: db.prepare(
      "INSERT INTO idx_state (source, value) VALUES (?, ?) ON CONFLICT (source) DO UPDATE SET value = excluded.value",
    ),
  };

  const tx = <T>(fn: () => T): Promise<T> => sqlTransaction(db, fn);
  const queued = <T>(fn: () => T): Promise<T> => sqlQueue(db, fn);

  const drop = (source: string, key: string) => {
    for (const r of q.chunkRids.all(source, key) as { rid: number }[])
      q.ftsDel.run(r.rid);
    q.chunkDel.run(source, key);
  };

  return {
    id: id ?? indexDefaults.sqlite.id,
    async upsert(docs) {
      await tx(() => {
        for (const d of docs) {
          drop(d.source, d.key);
          q.docPut.run(d.source, d.key, JSON.stringify(d.version ?? null));
          for (const c of d.chunks) {
            const n = norm(c.text);
            const row = q.chunkPut.get(
              d.source,
              d.key,
              c.id,
              c.text,
              n,
              c.at ?? null,
              c.attrs ? JSON.stringify(c.attrs) : null,
            ) as { rid: number };
            q.ftsPut.run(row.rid, n);
          }
        }
      });
    },
    async remove(source, keys) {
      await tx(() => {
        for (const key of keys) {
          drop(source, key);
          q.docDel.run(source, key);
        }
      });
    },
    async search(query) {
      const ts = terms(query.text);
      if (ts.length === 0) return [];
      const long = ts.filter((t) => [...t].length >= 3);
      const short = ts.filter((t) => [...t].length < 3);
      const where: string[] = [];
      const params: SqlValue[] = [];
      let from = "idx_chunk c";
      let score = "0";
      if (long.length > 0) {
        from = "idx_fts f JOIN idx_chunk c ON c.rid = f.rowid";
        where.push("idx_fts MATCH ?");
        params.push(long.map(quote).join(" AND "));
        score = "-bm25(idx_fts)";
      }
      for (const t of short) {
        where.push("instr(c.norm, ?) > 0");
        params.push(t);
      }
      if (query.sources) {
        where.push(
          `c.source IN (${query.sources.map(() => "?").join(", ") || "NULL"})`,
        );
        params.push(...query.sources);
      }
      if (query.keys) {
        where.push(
          `c.key IN (${query.keys.map(() => "?").join(", ") || "NULL"})`,
        );
        params.push(...query.keys);
      }
      for (const [k, v] of Object.entries(query.attrs ?? {})) {
        const path = `$.${JSON.stringify(k)}`;
        if (v === null) {
          where.push("json_extract(c.attrs, ?) IS NULL");
          params.push(path);
        } else if (typeof v === "boolean") {
          // json_extract turns true into 1; compare the JSON type instead.
          where.push("json_type(c.attrs, ?) = ?");
          params.push(path, v ? "true" : "false");
        } else if (typeof v === "number") {
          where.push(
            "json_type(c.attrs, ?) IN ('integer', 'real') AND json_extract(c.attrs, ?) = ?",
          );
          params.push(path, path, v);
        } else {
          where.push(
            "json_type(c.attrs, ?) = 'text' AND json_extract(c.attrs, ?) = ?",
          );
          params.push(path, path, v);
        }
      }
      if (query.since !== undefined || query.until !== undefined)
        where.push("c.at IS NOT NULL");
      if (query.since !== undefined) {
        where.push("c.at >= ?");
        params.push(query.since);
      }
      if (query.until !== undefined) {
        where.push("c.at <= ?");
        params.push(query.until);
      }
      const order =
        query.sort === "time"
          ? "c.at IS NULL, c.at DESC, score DESC"
          : "score DESC, c.at IS NULL, c.at DESC";
      const sql = `SELECT c.source, c.key, c.chunk_id, c.text, c.at, c.attrs, ${score} AS score FROM ${from}
        WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ?`;
      params.push(query.limit);
      const rows = (await queued(() => db.prepare(sql).all(...params))) as {
        source: string;
        key: string;
        chunk_id: string;
        text: string;
        at: string | null;
        attrs: string | null;
        score: number;
      }[];
      return rows.map((r) => {
        const hit: Hit = {
          source: r.source,
          key: r.key,
          chunkId: r.chunk_id,
          text: r.text,
          score: r.score,
        };
        if (r.at !== null) hit.at = r.at;
        if (r.attrs !== null)
          hit.attrs = JSON.parse(r.attrs) as Record<string, AttrValue>;
        return hit;
      });
    },
    async versions(source) {
      const rows = (await queued(() => q.versions.all(source))) as {
        key: string;
        version: string | null;
      }[];
      return new Map(
        rows.map((r) => [
          r.key,
          r.version === null
            ? null
            : (JSON.parse(r.version) as number | string | null),
        ]),
      );
    },
    state: {
      async get(source) {
        const r = (await queued(() => q.stateGet.get(source) ?? null)) as {
          value: string;
        } | null;
        return r ? JSON.parse(r.value) : undefined;
      },
      async set(source, value) {
        await queued(() => q.stateSet.run(source, JSON.stringify(value)));
      },
    },
    async clear(source) {
      await tx(() => {
        db.prepare(
          "DELETE FROM idx_fts WHERE rowid IN (SELECT rid FROM idx_chunk WHERE source = ?)",
        ).run(source);
        db.prepare("DELETE FROM idx_chunk WHERE source = ?").run(source);
        db.prepare("DELETE FROM idx_doc WHERE source = ?").run(source);
        db.prepare("DELETE FROM idx_state WHERE source = ?").run(source);
      });
    },
  };
}
