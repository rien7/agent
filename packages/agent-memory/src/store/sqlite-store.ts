/**
 * SQLite store over an injected connection, so the same code runs on
 * `bun:sqlite` and `node:sqlite` (`DatabaseSync`): pass either. Every
 * capability; `commit` is one transaction. Several agents can share one
 * database file by using different `space` names. Every call waits for the
 * connection's queue (`sqlQueue`), so it can share a connection with other
 * stores.
 */

import {
  type SqlDatabase,
  sqlQueue,
  sqlSetup,
  sqlTransaction,
} from "@rien7/agent-index";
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

export interface SqliteStoreOptions {
  db: SqlDatabase;
  /** Namespace inside the database (one per agent). */
  space: string;
  clock?: () => Date;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_doc (
  space TEXT NOT NULL, key TEXT NOT NULL, version INTEGER NOT NULL, updated_at TEXT NOT NULL,
  deleted INTEGER NOT NULL, content TEXT NOT NULL, seq INTEGER NOT NULL,
  PRIMARY KEY (space, key)
);
CREATE TABLE IF NOT EXISTS memory_revision (
  space TEXT NOT NULL, key TEXT NOT NULL, version INTEGER NOT NULL, at TEXT NOT NULL,
  attribution TEXT NOT NULL, content TEXT,
  PRIMARY KEY (space, key, version)
);
CREATE TABLE IF NOT EXISTS memory_seq (space TEXT PRIMARY KEY, seq INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS memory_line_meta (
  space TEXT NOT NULL, line_id TEXT NOT NULL, meta TEXT NOT NULL,
  PRIMARY KEY (space, line_id)
);
CREATE TABLE IF NOT EXISTS memory_state (
  space TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL,
  PRIMARY KEY (space, name)
);
CREATE TABLE IF NOT EXISTS memory_cleared (space TEXT PRIMARY KEY, version INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS memory_doc_seq ON memory_doc (space, seq);
`;

interface DocRow {
  key: string;
  version: number;
  updated_at: string;
  deleted: number;
  content: string;
}

const info = (r: DocRow): DocInfo => ({
  key: r.key,
  version: r.version,
  updatedAt: r.updated_at,
  deleted: r.deleted === 1,
  size: r.deleted === 1 ? 0 : r.content.length,
});

export function createSqliteStore({
  db,
  space,
  clock = () => new Date(),
}: SqliteStoreOptions): MemoryStore {
  sqlSetup(db, () => {
    // Other processes may hold the write lock for a moment: wait, do not fail.
    db.exec(
      `PRAGMA busy_timeout = ${memoryDefaults.sqliteStore.busyTimeoutMs}`,
    );
    db.exec(SCHEMA);
  });
  const q = {
    list: db.prepare(
      "SELECT key, version, updated_at, deleted, content FROM memory_doc WHERE space = ? ORDER BY key",
    ),
    read: db.prepare(
      "SELECT key, version, updated_at, deleted, content FROM memory_doc WHERE space = ? AND key = ?",
    ),
    upsert: db.prepare(
      `INSERT INTO memory_doc (space, key, version, updated_at, deleted, content, seq) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (space, key) DO UPDATE SET version = excluded.version, updated_at = excluded.updated_at,
       deleted = excluded.deleted, content = excluded.content, seq = excluded.seq`,
    ),
    revision: db.prepare(
      "INSERT INTO memory_revision (space, key, version, at, attribution, content) VALUES (?, ?, ?, ?, ?, ?)",
    ),
    history: db.prepare(
      "SELECT key, version, at, attribution, content FROM memory_revision WHERE space = ? AND key = ? ORDER BY version DESC LIMIT ?",
    ),
    seqGet: db.prepare("SELECT seq FROM memory_seq WHERE space = ?"),
    seqSet: db.prepare(
      "INSERT INTO memory_seq (space, seq) VALUES (?, ?) ON CONFLICT (space) DO UPDATE SET seq = excluded.seq",
    ),
    changes: db.prepare(
      "SELECT key, version, updated_at, deleted, content FROM memory_doc WHERE space = ? AND seq > ? ORDER BY seq",
    ),
    /** The highest version of what was cleared. */
    floorGet: db.prepare("SELECT version FROM memory_cleared WHERE space = ?"),
    floorSet: db.prepare(
      `INSERT INTO memory_cleared (space, version)
       SELECT ?, coalesce(max(version), 0) FROM memory_doc WHERE space = ?
       ON CONFLICT (space) DO UPDATE SET version = max(version, excluded.version)`,
    ),
    clear: ["doc", "revision", "line_meta", "state"].map((t) =>
      db.prepare(`DELETE FROM memory_${t} WHERE space = ?`),
    ),
    metaAll: db.prepare(
      "SELECT meta FROM memory_line_meta WHERE space = ? ORDER BY line_id",
    ),
    metaClear: db.prepare("DELETE FROM memory_line_meta WHERE space = ?"),
    metaPut: db.prepare(
      "INSERT INTO memory_line_meta (space, line_id, meta) VALUES (?, ?, ?)",
    ),
    stateGet: db.prepare(
      "SELECT value FROM memory_state WHERE space = ? AND name = ?",
    ),
    stateSet: db.prepare(
      "INSERT INTO memory_state (space, name, value) VALUES (?, ?, ?) ON CONFLICT (space, name) DO UPDATE SET value = excluded.value",
    ),
  };

  const row = (key: string) =>
    (q.read.get(space, key) ?? null) as DocRow | null;
  const seqNow = () =>
    ((q.seqGet.get(space) ?? null) as { seq: number } | null)?.seq ?? 0;

  const floor = () =>
    ((q.floorGet.get(space) ?? null) as { version: number } | null)?.version ??
    0;

  const check = (op: WriteOp): WriteResult | null => {
    const cur = row(op.key);
    if (op.base !== (cur?.version ?? 0))
      return { ok: false, reason: "conflict", current: cur ? info(cur) : null };
    if (writtenAt(op.at, clock()) === null)
      return {
        ok: false,
        reason: "rejected",
        detail: `invalid time ${op.at} for ${op.key}`,
      };
    if (op.content === null && (!cur || cur.deleted === 1)) {
      return {
        ok: false,
        reason: "rejected",
        detail: `nothing to delete at ${op.key}`,
      };
    }
    return null;
  };

  const apply = (op: WriteOp): DocInfo => {
    const version = (row(op.key)?.version ?? floor()) + 1;
    const at = writtenAt(op.at, clock()) as string;
    const seq = seqNow() + 1;
    q.seqSet.run(space, seq);
    q.upsert.run(
      space,
      op.key,
      version,
      at,
      op.content === null ? 1 : 0,
      op.content ?? "",
      seq,
    );
    q.revision.run(
      space,
      op.key,
      version,
      at,
      JSON.stringify(op.attribution),
      op.content,
    );
    return {
      key: op.key,
      version,
      updatedAt: at,
      deleted: op.content === null,
      size: op.content?.length ?? 0,
    };
  };

  const tx = <T>(fn: () => T): Promise<T> => sqlTransaction(db, fn);
  const queued = <T>(fn: () => T): Promise<T> => sqlQueue(db, fn);

  const saveMeta = (all: readonly LineMeta[]) => {
    // Metadata alone moves the revision too.
    q.seqSet.run(space, seqNow() + 1);
    q.metaClear.run(space);
    for (const m of all) q.metaPut.run(space, m.lineId, JSON.stringify(m));
  };

  return {
    id: `sqlite:${space}`,
    async list() {
      return ((await queued(() => q.list.all(space))) as DocRow[]).map(info);
    },
    async read(key) {
      const r = await queued(() => row(key));
      return r
        ? { ...info(r), content: r.deleted === 1 ? "" : r.content }
        : null;
    },
    async write(op) {
      return tx(() => check(op) ?? { ok: true as const, doc: apply(op) });
    },
    async revision() {
      return String(await queued(seqNow));
    },
    async commit(ops, meta, options): Promise<CommitResult> {
      const keys = new Set(ops.map((o) => o.key));
      if (keys.size !== ops.length)
        return { ok: false, reason: "rejected", detail: "duplicate key" };
      return tx((): CommitResult => {
        if (
          options?.revision !== undefined &&
          options.revision !== String(seqNow())
        )
          return { ok: false, reason: "stale" };
        for (const op of ops) {
          const bad = check(op);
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
        }
        const docs = ops.map(apply);
        if (meta) saveMeta(meta);
        return { ok: true, docs };
      });
    },
    async clear() {
      await tx(() => {
        q.floorSet.run(space, space);
        for (const erase of q.clear) erase.run(space);
        q.seqSet.run(space, seqNow() + 1);
      });
    },
    async history(key, { limit }) {
      const rows = (await queued(() => q.history.all(space, key, limit))) as {
        key: string;
        version: number;
        at: string;
        attribution: string;
        content: string | null;
      }[];
      return rows.map(
        (r): Revision => ({
          key: r.key,
          version: r.version,
          at: r.at,
          attribution: JSON.parse(r.attribution) as Attribution,
          content: r.content,
        }),
      );
    },
    async changes(cursor) {
      const after = cursor === null ? 0 : Number(cursor);
      return tx(() => ({
        changes: (q.changes.all(space, after) as DocRow[]).map(info),
        cursor: String(seqNow()),
      }));
    },
    async search(text, { limit }) {
      const needle = text.toLowerCase();
      const hits: SearchHit[] = [];
      for (const r of (await queued(() => q.list.all(space))) as DocRow[]) {
        if (r.deleted === 1) continue;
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
          (await queued(() => q.metaAll.all(space))) as { meta: string }[]
        ).map((r) => JSON.parse(r.meta) as LineMeta);
      },
      async save(all) {
        await tx(() => saveMeta(all));
      },
    },
    state: {
      async get(name) {
        const r = (await queued(() => q.stateGet.get(space, name) ?? null)) as {
          value: string;
        } | null;
        return r ? JSON.parse(r.value) : undefined;
      },
      async set(name, value) {
        await queued(() => q.stateSet.run(space, name, JSON.stringify(value)));
      },
    },
  };
}
