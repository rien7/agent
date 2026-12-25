/**
 * The search index contract: a derived, rebuildable view over one or more
 * corpora (an agent's notes, its conversations, …). Nothing is ever written
 * to an index that is not also somewhere authoritative; dropping it and
 * syncing again must give the same answers.
 *
 * Documents are split into chunks (a note's lines, a conversation's
 * messages); hits are chunks. Matching is the same on every backend: every
 * whitespace-separated term of the query occurs in the chunk, ignoring case.
 * Ranking may differ by backend (BM25, term frequency…).
 *
 * Capabilities by presence, as everywhere in this repo. Every backend passes
 * `@rien7/agent-index/testkit`.
 *
 * Pure types: no IO.
 */

export type AttrValue = string | number | boolean | null;

export interface Chunk {
  /** Unique within its document (a line id, a message id). */
  id: string;
  text: string;
  /** ISO time the chunk's content was written or sent. */
  at?: string;
  /** Filterable attributes (author, role, conversation…). */
  attrs?: Readonly<Record<string, AttrValue>>;
}

export interface IndexDoc {
  /** Corpus name: "memory", "conversation"… */
  source: string;
  /** Unique within the source (a note key, a conversation id). */
  key: string;
  /** The authoritative version this content came from, for incremental sync. */
  version?: number | string;
  chunks: readonly Chunk[];
}

export interface Query {
  text: string;
  sources?: readonly string[];
  /** Only these document keys. */
  keys?: readonly string[];
  /** Attribute equality filters, all of which must hold. */
  attrs?: Readonly<Record<string, AttrValue>>;
  /** Inclusive ISO bounds on `Chunk.at`; chunks without `at` are excluded when either is set. */
  since?: string;
  until?: string;
  /** "relevance" (default) or newest first. */
  sort?: "relevance" | "time";
  limit: number;
}

export interface Hit {
  source: string;
  key: string;
  chunkId: string;
  text: string;
  at?: string;
  attrs?: Record<string, AttrValue>;
  /** Higher is better; comparable only within one result list. */
  score: number;
}

export interface SearchIndex {
  /** Instance label for logs; never branch on it. */
  readonly id: string;
  /** Replace each document's chunks entirely. */
  upsert(docs: readonly IndexDoc[]): Promise<void>;
  remove(source: string, keys: readonly string[]): Promise<void>;
  search(query: Query, signal?: AbortSignal): Promise<Hit[]>;
  /** Versions currently indexed for a source (key → version). */
  versions(source: string): Promise<Map<string, number | string | null>>;
  /** Per-source sync state (a changes cursor, say). */
  state: {
    get(source: string): Promise<unknown>;
    set(source: string, value: unknown): Promise<void>;
  };
  /** Drop everything of one source (before a rebuild). */
  clear?(source: string): Promise<void>;
}

/** Query terms: whitespace-separated, lowercased, deduplicated. */
export function terms(text: string): string[] {
  return [
    ...new Set(
      text
        .normalize("NFKC")
        .toLowerCase()
        .split(/\s+/u)
        .filter((t) => t !== ""),
    ),
  ];
}
