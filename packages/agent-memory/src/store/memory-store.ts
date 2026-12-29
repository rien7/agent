/**
 * In-memory store: every capability, no persistence. For tests and for
 * short-lived agents. Not safe across processes.
 */

import type { LineMeta } from "../core/lineage.ts";
import { writtenAt } from "../core/time.ts";
import { memoryDefaults } from "../defaults.ts";
import type {
  CommitResult,
  Doc,
  DocInfo,
  MemoryStore,
  Revision,
  SearchHit,
  WriteOp,
  WriteResult,
} from "./types.ts";

interface Entry {
  info: DocInfo;
  content: string;
  revisions: Revision[];
}

export interface MemoryStoreOptions {
  /** Default: memoryDefaults.memoryStore.id. */
  id?: string;
  clock?: () => Date;
}

export function createMemoryStore(
  options: MemoryStoreOptions = {},
): MemoryStore {
  const clock = options.clock ?? (() => new Date());
  const docs = new Map<string, Entry>();
  const log: { seq: number; key: string }[] = [];
  let seq = 0;
  let meta: LineMeta[] = [];
  let moves = 0;
  /** The highest version of what was cleared. */
  let floor = 0;
  const state = new Map<string, unknown>();

  const check = (op: WriteOp): WriteResult | null => {
    const cur = docs.get(op.key);
    const version = cur?.info.version ?? 0;
    if (op.base !== version)
      return {
        ok: false,
        reason: "conflict",
        current: cur ? { ...cur.info } : null,
      };
    if (writtenAt(op.at, clock()) === null)
      return {
        ok: false,
        reason: "rejected",
        detail: `invalid time ${op.at} for ${op.key}`,
      };
    if (op.content === null && (!cur || cur.info.deleted)) {
      return {
        ok: false,
        reason: "rejected",
        detail: `nothing to delete at ${op.key}`,
      };
    }
    return null;
  };

  const apply = (op: WriteOp): DocInfo => {
    const cur = docs.get(op.key);
    const at = writtenAt(op.at, clock()) as string;
    const info: DocInfo = {
      key: op.key,
      version: (cur?.info.version ?? floor) + 1,
      updatedAt: at,
      deleted: op.content === null,
      size: op.content?.length ?? 0,
    };
    const revision: Revision = {
      key: op.key,
      version: info.version,
      at,
      attribution: op.attribution,
      content: op.content,
    };
    docs.set(op.key, {
      info,
      content: op.content ?? "",
      revisions: [...(cur?.revisions ?? []), revision],
    });
    log.push({ seq: ++seq, key: op.key });
    moves++;
    return { ...info };
  };

  const saveMeta = (all: readonly LineMeta[]) => {
    meta = structuredClone([...all]);
    moves++;
  };

  return {
    id: options.id ?? memoryDefaults.memoryStore.id,
    async list() {
      return [...docs.values()]
        .map((e) => ({ ...e.info }))
        .sort((a, b) => a.key.localeCompare(b.key));
    },
    async read(key) {
      const e = docs.get(key);
      return e ? ({ ...e.info, content: e.content } satisfies Doc) : null;
    },
    async write(op) {
      return check(op) ?? { ok: true, doc: apply(op) };
    },
    async revision() {
      return String(moves);
    },
    async commit(ops, nextMeta, options): Promise<CommitResult> {
      if (options?.revision !== undefined && options.revision !== String(moves))
        return { ok: false, reason: "stale" };
      const seen = new Set<string>();
      for (const op of ops) {
        if (seen.has(op.key))
          return {
            ok: false,
            reason: "rejected",
            detail: `duplicate key ${op.key}`,
          };
        seen.add(op.key);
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
      const out = ops.map(apply);
      if (nextMeta) saveMeta(nextMeta);
      return { ok: true, docs: out };
    },
    async clear() {
      floor = Math.max(floor, ...[...docs.values()].map((e) => e.info.version));
      docs.clear();
      log.length = 0;
      seq++;
      state.clear();
      saveMeta([]);
    },
    async history(key, { limit }) {
      return [...(docs.get(key)?.revisions ?? [])].reverse().slice(0, limit);
    },
    async changes(cursor) {
      const after = cursor === null ? 0 : Number(cursor);
      const keys = new Map<string, number>();
      for (const e of log) if (e.seq > after) keys.set(e.key, e.seq);
      const changes = [...keys.entries()]
        .sort((a, b) => a[1] - b[1])
        .map(([key]) => ({ ...(docs.get(key) as Entry).info }));
      return { changes, cursor: String(seq) };
    },
    async search(q, { limit }) {
      const hits: SearchHit[] = [];
      const needle = q.toLowerCase();
      for (const e of [...docs.values()].sort((a, b) =>
        a.info.key.localeCompare(b.info.key),
      )) {
        if (e.info.deleted) continue;
        e.content.split("\n").forEach((text, line) => {
          if (text.toLowerCase().includes(needle))
            hits.push({ key: e.info.key, line, text });
        });
      }
      return hits.slice(0, limit);
    },
    meta: {
      async load() {
        return structuredClone(meta);
      },
      async save(all) {
        saveMeta(all);
      },
    },
    state: {
      async get(name) {
        return structuredClone(state.get(name));
      },
      async set(name, value) {
        state.set(name, structuredClone(value));
      },
    },
  };
}
