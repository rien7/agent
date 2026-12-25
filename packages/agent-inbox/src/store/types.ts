/**
 * The store port: primitive reads and writes inside a transaction. Every
 * rule (held, idempotency, routing, the inbox order) lives above it, in
 * `createInbox`, so backends stay small and every backend must pass
 * `storeContract` (`/testkit`).
 *
 * Writers of one stream are serialised by `lock`, so the held check and the
 * seq it allocates hold across connections.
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
    channel: string,
    chat: string,
    thread: string | null,
  ): Promise<string | null>;
  /** Streams the member belongs to. */
  streamsOf(member: string): Promise<string[]>;

  /** Append; `entry.seq` must be the stream's seq + 1. Sets the stream's seq and lastAt. */
  insert(entry: Entry): Promise<void>;
  entries(stream: string, query: EntryQuery): Promise<Entry[]>;
  entry(stream: string, seq: number): Promise<Entry | null>;
  byId(id: string): Promise<Entry | null>;
  byKey(stream: string, key: string): Promise<Entry | null>;
  /** How many entries after `after` were written by someone other than `notAuthor`. */
  count(stream: string, after: number, notAuthor: string): Promise<number>;

  external(
    channel: string,
    chat: string,
    externalId: string,
  ): Promise<ExternalRef | null>;
  addExternal(ref: ExternalRef): Promise<void>;
  /** The outside ids of one entry, in the order they were added. */
  externalsOf(stream: string, seq: number): Promise<ExternalRef[]>;

  addDelivery(delivery: Delivery): Promise<void>;
  saveDelivery(delivery: Delivery): Promise<void>;
  /** Pending deliveries due at `now`, oldest first. */
  due(now: string, limit: number): Promise<Delivery[]>;
  deliveries(stream: string, seq: number): Promise<Delivery[]>;
  /** A pending delivery of an earlier entry to the same chat exists (order is kept per chat). */
  pendingBefore(
    stream: string,
    channel: string,
    chat: string,
    seq: number,
  ): Promise<boolean>;

  cursor(reader: string, stream: string): Promise<Cursor | null>;
  saveCursor(cursor: Cursor): Promise<void>;
}

export interface InboxStore {
  /** Run `fn` atomically: every write or none. */
  transaction<T>(fn: (tx: InboxTx) => Promise<T>): Promise<T>;
}
