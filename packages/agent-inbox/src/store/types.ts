/**
 * The store port: primitive reads and writes inside a transaction. Every
 * rule (held, idempotency, routing, the inbox order) lives above it, in
 * `createInbox`, so backends stay small and every backend must pass
 * `storeContract` (`/testkit`).
 *
 * Writers of one stream are serialised by `lock`, so the held check and the
 * seq it allocates hold across connections. `nextRev` serialises every
 * writer until commit, so revs become visible in order: a reader of
 * `changes` never sees rev n + 1 while rev n is still to come.
 */

import type {
  Cursor,
  Delivery,
  Entry,
  ExternalRef,
  Stream,
  StreamState,
} from "../types.ts";

export interface EntryQuery {
  /** Entries with seq greater than this; default 0. */
  after?: number;
  /** Entries with seq less than this. */
  before?: number;
  limit: number;
  /** Newest first; default oldest first. */
  desc?: boolean;
}

export interface InboxTx {
  stream(id: string): Promise<StreamState | null>;
  /** The stream, locked for writing until the transaction ends. */
  lock(id: string): Promise<StreamState | null>;
  /** Create or replace a stream's description (members, bindings…); its seq stays. */
  saveStream(stream: Stream): Promise<void>;
  /** The stream bound to this chat (and thread; null: no thread). */
  bound(
    bridge: string,
    chat: string,
    thread: string | null,
  ): Promise<string | null>;
  /** Streams the member belongs to. */
  streamsOf(member: string): Promise<string[]>;

  /** The next rev, held by this transaction until it ends. */
  nextRev(): Promise<number>;
  /** Append; `entry.seq` must be the stream's seq + 1. Sets the stream's seq and lastAt. */
  insert(entry: Entry): Promise<void>;
  /** Entries with rev greater than `after`, in rev order. */
  changes(after: number, limit: number): Promise<Entry[]>;
  /** The last rev written; 0 when nothing was. */
  head(): Promise<number>;
  entries(stream: string, query: EntryQuery): Promise<Entry[]>;
  entry(stream: string, seq: number): Promise<Entry | null>;
  byId(id: string): Promise<Entry | null>;
  byKey(stream: string, key: string): Promise<Entry | null>;
  /** How many entries after `after` were written by someone other than `notAuthor`. */
  count(stream: string, after: number, notAuthor: string): Promise<number>;

  external(
    bridge: string,
    chat: string,
    externalId: string,
  ): Promise<ExternalRef | null>;
  addExternal(ref: ExternalRef): Promise<void>;
  /** The outside ids of one entry, in the order they were added. */
  externalsOf(stream: string, seq: number): Promise<ExternalRef[]>;

  addDelivery(delivery: Delivery): Promise<void>;
  saveDelivery(delivery: Delivery): Promise<void>;
  /** Pending deliveries due at `now`, oldest first; to these bridges only, when given. */
  due(
    now: string,
    limit: number,
    bridges?: readonly string[],
  ): Promise<Delivery[]>;
  deliveries(stream: string, seq: number): Promise<Delivery[]>;
  /** A pending delivery of an earlier entry to the same chat exists (order is kept per chat). */
  pendingBefore(
    stream: string,
    bridge: string,
    chat: string,
    seq: number,
  ): Promise<boolean>;

  /** The seq of the member's last message in the stream; 0: none. */
  lastBy(stream: string, author: string): Promise<number>;

  cursor(reader: string, stream: string): Promise<Cursor | null>;
  saveCursor(cursor: Cursor): Promise<void>;

  /** A consumer's position: the last rev it handled. */
  position(name: string): Promise<number | null>;
  /** Moves a position forward only: an older rev (a slower copy of the consumer) leaves it. */
  savePosition(name: string, rev: number): Promise<void>;
}

export interface InboxStore {
  /** Run `fn` atomically: every write or none. */
  transaction<T>(fn: (tx: InboxTx) => Promise<T>): Promise<T>;
}
