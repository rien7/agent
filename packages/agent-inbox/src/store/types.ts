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
  Wiped,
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

/** An entry that is no longer there: where it was, and what it was about. */
export type Purged = Pick<Entry, "stream" | "seq" | "replyTo" | "target">;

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
  /** Streams with a binding of this bridge. */
  boundTo(bridge: string): Promise<string[]>;
  /** The stream and everything in it: entries, outside ids, deliveries, cursors, marks. Its revs are not given again. */
  removeStream(id: string): Promise<void>;

  /** The next rev, held by this transaction until it ends. */
  nextRev(): Promise<number>;
  /** Append; `entry.seq` must be the stream's seq + 1. Sets the stream's seq and lastAt. */
  insert(entry: Entry): Promise<void>;
  /** Entries with rev greater than `after`, in rev order. */
  changes(after: number, limit: number): Promise<Entry[]>;
  /** The last rev written; 0 (or what the store was made to start after) when nothing was. */
  head(): Promise<number>;
  /** Nobody else writes an entry until this transaction ends. */
  holdLog(): Promise<void>;

  /** Entries that are not wiped with rev greater than `after`, in rev order. */
  kept(after: number, limit: number): Promise<Entry[]>;
  /** Empty the entry's body and note `wiped`; everything else stays. */
  wipe(stream: string, seq: number, wiped: Wiped): Promise<void>;
  /**
   * Remove entries wiped before `wipedBefore`, with their outside ids and
   * deliveries, but those an entry that is not wiped changes (`target`).
   * Which went. Seqs and revs are not given again.
   */
  purge(wipedBefore: string): Promise<Purged[]>;

  entries(stream: string, query: EntryQuery): Promise<Entry[]>;
  entry(stream: string, seq: number): Promise<Entry | null>;
  byId(id: string): Promise<Entry | null>;
  byKey(stream: string, key: string): Promise<Entry | null>;
  /** The entries that answer this one (`replyTo`) or change it (`target`), oldest first. By an index: not a walk through the stream. */
  about(stream: string, seq: number): Promise<Entry[]>;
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
  removePosition(name: string): Promise<void>;
  /** The names of positions that start with this. */
  positions(prefix: string): Promise<string[]>;

  /** Put an entry in the set of this name (`Inbox.marked`), or take it out; as it is already: nothing. */
  mark(name: string, stream: string, seq: number, on: boolean): Promise<void>;
  /** The set of this name, by stream and seq. Of a removed stream there is nothing in it. */
  marked(name: string): Promise<{ stream: string; seq: number }[]>;
}

/** Every store takes these. */
export interface StoreOptions {
  /**
   * The rev of the first entry, for a record that has none yet; default 1.
   * A record that takes the place of a lost one starts past it (the time in
   * ms), so that a reader's old position is not taken for one in this.
   */
  firstRev?: number;
}

/** `firstRev` as the rev before it, which an unused record is set to. */
export function revBefore(firstRev = 1): number {
  if (!Number.isSafeInteger(firstRev) || firstRev < 1)
    throw new Error(`firstRev: a whole number from 1, not ${firstRev}`);
  return firstRev - 1;
}

export interface InboxStore {
  /** Run `fn` atomically: every write or none. */
  transaction<T>(fn: (tx: InboxTx) => Promise<T>): Promise<T>;
}
