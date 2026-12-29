/**
 * The storage contract of a memory: one agent's notes, wherever they live.
 *
 * A store holds documents addressed by path-like keys ("MEMORY.md",
 * "notes/people.md"); keys need not be files. Every write is a
 * compare-and-swap on the document's version and carries an attribution, so
 * a store's revisions are the record stream every projection (blame, line
 * metadata, catalog) is computed from.
 *
 * Capabilities are expressed by presence, as in oar: an optional member that
 * is absent is not available, and callers decide by reading the member, never
 * by the backend's name. Every backend must pass `@rien7/agent/memory/testkit`.
 *
 * Pure types: no IO.
 */

import type { Attribution, LineMeta } from "../core/lineage.ts";

export interface DocInfo {
  key: string;
  /** Starts at 1 on creation (after a `clear`, above every version there was) and grows by 1 on every write, deletion included. 0 is "never existed". */
  version: number;
  updatedAt: string;
  deleted: boolean;
  /** UTF-16 length of the content (0 when deleted). */
  size: number;
}

export interface Doc extends DocInfo {
  /** Empty when deleted. */
  content: string;
}

export interface Revision {
  key: string;
  version: number;
  at: string;
  attribution: Attribution;
  /** null for a deletion. */
  content: string | null;
}

export interface WriteOp {
  key: string;
  /** null deletes (soft: the history keeps it and a later write restores it). */
  content: string | null;
  /** The version the writer read: 0 to create a key that never existed. */
  base: number;
  attribution: Attribution;
  /**
   * When this content was written, for an import that keeps its times (any
   * ISO time): the revision's `at` and the document's `updatedAt`. Default:
   * now. Versions still count in the order of the writes.
   */
  at?: string;
}

export type WriteResult =
  | { ok: true; doc: DocInfo }
  | { ok: false; reason: "conflict"; current: DocInfo | null }
  | { ok: false; reason: "rejected"; detail: string };

export type CommitResult =
  | { ok: true; docs: DocInfo[] }
  /** Something was written since `CommitOptions.revision`; nothing was applied. */
  | { ok: false; reason: "stale" }
  | { ok: false; reason: "conflict"; key: string; current: DocInfo | null }
  | { ok: false; reason: "rejected"; detail: string };

export interface CommitOptions {
  /** Apply only if the store is still at this `revision()`; else `stale`, checked before any op. */
  revision?: string;
}

export interface SearchHit {
  key: string;
  /** 0-based line. */
  line: number;
  text: string;
}

/** Side storage for per-line metadata (live lines and tombstones). Whole-set replacement. */
export interface LineMetaStore {
  load(signal?: AbortSignal): Promise<LineMeta[]>;
  save(all: readonly LineMeta[]): Promise<void>;
}

/** Small JSON state the memory keeps beside the notes (upkeep checkpoint, say). */
export interface StateStore {
  get(name: string, signal?: AbortSignal): Promise<unknown>;
  set(name: string, value: unknown): Promise<void>;
}

export interface MemoryStore {
  /** Instance label for logs; never branch on it. */
  readonly id: string;

  list(signal?: AbortSignal): Promise<DocInfo[]>;
  /** null when the key never existed; a deleted doc comes back with `deleted: true`. */
  read(key: string, signal?: AbortSignal): Promise<Doc | null>;
  write(op: WriteOp): Promise<WriteResult>;

  /**
   * Atomic: every op applies, or none does; line metadata, when given, is
   * saved in the same unit. No ops: the metadata alone.
   */
  commit?(
    ops: readonly WriteOp[],
    meta?: readonly LineMeta[],
    options?: CommitOptions,
  ): Promise<CommitResult>;
  /**
   * Where the store is: another value after every write of a document or of
   * line metadata, by any process. A store that has it takes
   * `CommitOptions.revision`. Line metadata is saved as a whole, worked out
   * from what was read, so without this two processes that write at once can
   * lose each other's.
   */
  revision?(signal?: AbortSignal): Promise<string>;
  /** Revisions of one key, newest first; a store may be told to let old ones go. */
  history?(
    key: string,
    opts: { limit: number },
    signal?: AbortSignal,
  ): Promise<Revision[]>;
  /**
   * Erase everything: documents, soft-deleted ones too, their revisions, line
   * metadata and state. Nothing says what was there: `list` is empty, and
   * `changes` names none of it. Keys are created anew, with base 0, but their
   * versions go on above every one there was: a base, an index or a cursor
   * from before never fits what is written after.
   */
  clear?(): Promise<void>;
  /** Docs changed after a cursor (null: from the beginning), oldest first. */
  changes?(
    cursor: string | null,
    signal?: AbortSignal,
  ): Promise<{ changes: DocInfo[]; cursor: string }>;
  /** Substring search over live docs. */
  search?(
    q: string,
    opts: { limit: number },
    signal?: AbortSignal,
  ): Promise<SearchHit[]>;
  meta?: LineMetaStore;
  state?: StateStore;
}
