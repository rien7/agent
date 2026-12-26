/**
 * In-memory index: for tests, small corpora and processes without SQLite.
 * Linear scan; ranking by term occurrences over chunk length.
 */

import { indexDefaults } from "./defaults.ts";
import {
  type AttrValue,
  type Chunk,
  type Hit,
  type Query,
  type SearchIndex,
  terms,
} from "./types.ts";

interface Stored {
  version: number | string | null;
  chunks: Chunk[];
}

export function matches(
  chunk: Chunk,
  query: Query,
  ts: readonly string[],
): number | null {
  const text = chunk.text.normalize("NFKC").toLowerCase();
  let score = 0;
  for (const t of ts) {
    const n = text.split(t).length - 1;
    if (n === 0) return null;
    score += n;
  }
  if (query.attrs) {
    for (const [k, v] of Object.entries(query.attrs))
      if ((chunk.attrs?.[k] ?? null) !== v) return null;
  }
  if (query.since !== undefined || query.until !== undefined) {
    if (chunk.at === undefined) return null;
    if (query.since !== undefined && chunk.at < query.since) return null;
    if (query.until !== undefined && chunk.at > query.until) return null;
  }
  return score / Math.sqrt(Math.max(1, [...text].length));
}

export function createMemoryIndex(
  options: {
    /** Default: indexDefaults.memory.id. */
    id?: string;
  } = {},
): SearchIndex {
  const docs = new Map<string, Map<string, Stored>>();
  const state = new Map<string, unknown>();
  const bucket = (source: string) => {
    let b = docs.get(source);
    if (!b) {
      b = new Map();
      docs.set(source, b);
    }
    return b;
  };
  return {
    id: options.id ?? indexDefaults.memory.id,
    async upsert(list) {
      for (const d of list)
        bucket(d.source).set(d.key, {
          version: d.version ?? null,
          chunks: structuredClone([...d.chunks]),
        });
    },
    async remove(source, keys) {
      const b = bucket(source);
      for (const k of keys) b.delete(k);
    },
    async search(query) {
      const ts = terms(query.text);
      if (ts.length === 0) return [];
      const hits: Hit[] = [];
      for (const [source, b] of docs) {
        if (query.sources && !query.sources.includes(source)) continue;
        for (const [key, d] of b) {
          if (query.keys && !query.keys.includes(key)) continue;
          for (const c of d.chunks) {
            const score = matches(c, query, ts);
            if (score === null) continue;
            const hit: Hit = {
              source,
              key,
              chunkId: c.id,
              text: c.text,
              score,
            };
            if (c.at !== undefined) hit.at = c.at;
            if (c.attrs)
              hit.attrs = { ...c.attrs } as Record<string, AttrValue>;
            hits.push(hit);
          }
        }
      }
      hits.sort(
        query.sort === "time"
          ? (a, b) =>
              (b.at ?? "").localeCompare(a.at ?? "") || b.score - a.score
          : (a, b) =>
              b.score - a.score || (b.at ?? "").localeCompare(a.at ?? ""),
      );
      return hits.slice(0, query.limit);
    },
    async versions(source) {
      return new Map([...bucket(source)].map(([k, d]) => [k, d.version]));
    },
    state: {
      async get(source) {
        return structuredClone(state.get(source));
      },
      async set(source, value) {
        state.set(source, structuredClone(value));
      },
    },
    async clear(source) {
      docs.delete(source);
      state.delete(source);
    },
  };
}
