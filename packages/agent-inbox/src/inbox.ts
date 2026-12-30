/**
 * The inbox: a shared record of streams, each reader's positions in them,
 * and the record's sync with outside chats, through bridges.
 *
 * - Unread: entries after the reader's `seen` written by someone else.
 * - Waiting on you: entries `awaits` says expect the reader (by default: a
 *   message in a two-party stream, or one that mentions you), until the
 *   reader has posted in the stream after them or marked them done. Reading
 *   does not end a wait. It goes by position: whether the post was an answer
 *   is not inferred.
 * - The inbox (`list`): streams with something unread or waiting, or not yet
 *   done when they settle by `done`; waiting ones first, longest wait first, then the
 *   newest activity first.
 * - Held: an append carries the author's `seen` as its basis; when someone
 *   else spoke after it, nothing is written and the newer entries are given
 *   back (and are then seen). Events never hold.
 * - Reading is contiguous: a page starts after `seen` and moves it.
 * - Idempotent: an inbound (bridge, chat, externalId) is taken once; an
 *   append with a key already used returns that entry, or `conflict` when
 *   the content differs.
 * - Membership is permission: only members read a stream or write to it.
 * - Forgetting is the host's: `wipe` empties an entry and keeps its place and
 *   ids, `purge` drops those, `removeStream` a whole stream. Nothing here
 *   forgets by itself.
 *
 * Writes go through one store transaction each; events are emitted after
 * the transaction commits.
 *
 * Two ways to follow the record:
 * - `on`: live events, at most once, to this process. With `pollMs`, entries
 *   other processes write come too (read from the change log; positions
 *   they move do not).
 * - `consume`: every entry in rev order, at least once, from a position the
 *   store keeps under a name: what a consumer missed while it was down it
 *   gets when it starts again.
 */

import {
  type Bridge,
  BridgeError,
  type BridgeKv,
  type BridgePort,
  type BridgeState,
  type BridgeTarget,
  type OutAction,
  type OutPart,
  splitText,
} from "./bridges.ts";
import { inboxDefaults } from "./defaults.ts";
import { project, type ViewEntry, view } from "./project.ts";
import type { InboxStore, InboxTx, Purged } from "./store/types.ts";
import {
  type AuthorKind,
  type Binding,
  type Cursor,
  type Delivery,
  type DoneReason,
  type Entry,
  type EntryBody,
  type EntryKind,
  type EntryWake,
  type ExternalRef,
  type Member,
  ref,
  type Stream,
  type StreamState,
} from "./types.ts";

/** Does `entry` expect `reader`? `replied`: the entry it replies to. */
export type Awaits = (
  entry: Entry,
  stream: Stream,
  reader: string,
  replied?: Entry,
) => boolean;

/**
 * A message that mentions the reader, that replies to the reader's own
 * entry, or, mentioning nobody, one in a two-party stream. A reply to a
 * system member's entry (a card it posted) is for that member and whoever
 * the entry mentions, unless the reply mentions the reader.
 * An entry that says how it wakes (`Entry.wake`) is written for whoever reads
 * it: it expects every reader but its author, of any kind.
 */
export const defaultAwaits: Awaits = (entry, stream, reader, replied) => {
  if (entry.author.id === reader) return false;
  if (entry.wake !== undefined) return true;
  if (entry.kind !== "message") return false;
  const mentioned = (entry.mentions ?? []).includes(reader);
  if (mentioned) return true;
  if (replied?.author.id === reader) return true;
  if (replied?.author.kind === "system" && replied.author.id !== reader)
    return (replied.mentions ?? []).includes(reader);
  if (entry.mentions?.length) return false;
  return stream.members.filter((m) => m.kind !== "system").length <= 2;
};

/** Who wrote (or read) on a bridge's platform, as the bridge reports it. */
export interface Identity {
  bridge: string;
  chat: string;
  thread?: string;
  /** The platform's id for them. */
  id: string;
  /** Absent for a read receipt. */
  kind?: AuthorKind;
  /** The name shown there: anyone may choose it, so it proves nothing. */
  name?: string;
}

/** The member an identity is; null: the identity itself, as reported. */
export type Identify = (
  who: Identity,
) => Member | null | Promise<Member | null>;

/** An entry about to be sent out, for `Deliver`. */
export interface Outgoing {
  entry: Entry;
  stream: StreamState;
  /** The outside chat it came from; null: written in the record. */
  from: Binding | null;
  /** The entries before it in the stream, newest first. */
  recent(limit: number): Promise<Entry[]>;
}

/**
 * Which outside chats an entry is sent to. Runs inside the transaction that
 * writes the entry: what it throws leaves nothing written. It must not use
 * the inbox (`recent` is there for what was said before), nor, on SQLite, any
 * store on the inbox's connection: there the call rejects (`SqlError`,
 * `nested`). On the other stores a call to the inbox can wait forever.
 */
export type Deliver = (
  out: Outgoing,
) => readonly Binding[] | Promise<readonly Binding[]>;

const sameBinding = (a: Binding, b: Binding) =>
  a.bridge === b.bridge &&
  a.chat === b.chat &&
  (a.thread ?? null) === (b.thread ?? null);

/** Every binding of the stream but the one the entry came from; an event: none. */
export const defaultDeliver = ({
  entry,
  stream,
  from,
}: Pick<Outgoing, "entry" | "stream" | "from">): Binding[] =>
  entry.kind === "event"
    ? []
    : stream.bindings.filter((b) => !from || !sameBinding(b, from));

export type InboxErrorCode =
  | "not_found"
  | "not_member"
  | "conflict"
  /** Refused by whoever wraps the inbox (a host's rule on who may be written to). */
  | "denied"
  | "invalid";

export class InboxError extends Error {
  readonly code: InboxErrorCode;
  /** `conflict`: the entry that has the key. */
  readonly entry?: Entry;
  constructor(code: InboxErrorCode, message: string, entry?: Entry) {
    super(message);
    this.name = "InboxError";
    this.code = code;
    if (entry) this.entry = entry;
  }
}

export interface IngestInput {
  bridge: string;
  chat: string;
  thread?: string;
  externalId: string;
  author: Member;
  kind?: "message" | "event" | "edit" | "retract";
  body: EntryBody;
  /** When it was written there; default now. */
  at?: string;
  /** Whom it names, as the bridge names authors: each is the member `identify` makes of them, or that id itself. */
  mentions?: string[];
  /** It names the bridge's own account (an @ of the bot): it mentions `PortHooks.self`. */
  mentionsSelf?: boolean;
  /** What the chat is called there (a group's name): a stream it goes to that has no title takes it. */
  chatName?: string;
  /** The bridge's own account was just added to the chat, by the author: an event (`kind: "event"`), for the host's `route` to start the chat there or not. */
  added?: true;
  /** The bridge's id of the message this answers. */
  replyTo?: string;
  /** `edit` / `retract`: the bridge's id of the message it changes. */
  target?: string;
}

export type IngestResult =
  | { status: "added"; entry: Entry }
  /** Taken before. `same`: with this text, which is also known when it was wiped since. */
  | { status: "duplicate"; entry: Entry | null; same: boolean }
  /** No stream for the chat (`route` declined), or an edit of something unknown. */
  | { status: "ignored"; reason: "unrouted" | "unknown_target" };

export interface AppendInput {
  /** A member of the stream. */
  author: string;
  kind?: EntryKind;
  body: EntryBody;
  mentions?: string[];
  replyTo?: number;
  target?: number;
  /** Idempotency key, unique per stream. */
  key?: string;
  /** How it wakes its reader, when not by who wrote it (`EntryWake`). */
  wake?: EntryWake;
}

export interface AppendOptions {
  /**
   * The position the author spoke from; default the author's `seen`. Null:
   * no check (the author decided to speak regardless).
   */
  basis?: number | null;
  /**
   * Entries it is held with stay unread: `seen` does not move, and they are
   * those after the basis. For an author that speaks from a peek
   * (`read({ peek })`), whose reading is not that of the member.
   */
  keep?: boolean;
  /** The outside chats it is sent to, instead of what `InboxOptions.deliver` says; `[]`: it stays in the record. */
  deliver?: readonly Binding[];
}

export type AppendResult =
  | { status: "added"; entry: Entry }
  /** The key was used before with the same content. */
  | { status: "duplicate"; entry: Entry }
  /** Others spoke after the basis: nothing was written; these are now seen (not with `keep`). */
  | { status: "held"; entries: ViewEntry[] };

export interface InboxItem {
  stream: string;
  ref: string;
  kind: string;
  title?: string;
  settle: "read" | "done";
  unread: number;
  /** Unread entries the reader was not yet told about. */
  untold: number;
  /** Entries waiting on the reader, read or not. */
  waiting: number;
  /** The same, by who wrote them: a person waits differently from an agent. */
  waitingBy: Record<AuthorKind, number>;
  /** Unread messages (not events or changes) by who wrote them, waiting on the reader or not. */
  messagesBy: Record<AuthorKind, number>;
  /** When the oldest of them was written. */
  waitingSince?: string;
  /** Those of them still unread: what is new to wake for. */
  waitingUnread: number;
  /** The same, by who wrote them. */
  waitingUnreadBy: Record<AuthorKind, number>;
  /** Of those, the ones that say how they wake (`Entry.wake`), by how. Absent: none do. */
  waitingUnreadAs?: Record<EntryWake, number>;
  /** And those that do not, by who wrote them: what wakes as before. Absent: all of them. */
  waitingUnreadPlainBy?: Record<AuthorKind, number>;
  /** When the oldest of those was written. */
  waitingUnreadSince?: string;
  mentionsYou: boolean;
  newestAt: string | null;
  /** The stream's last seq. */
  seq: number;
  /** The reader's `seen` there. */
  seen: number;
  /** The newest entry by someone else: a preview, not a read. */
  latest?: {
    author: Member;
    kind: EntryKind;
    text: string;
    at: string;
    /** The bridge it came in through. */
    via?: string;
    data?: Record<string, unknown>;
  };
}

export interface Page {
  stream: string;
  entries: ViewEntry[];
  /** The last seq in the page (the position it moves `seen` to). */
  through: number;
  /** Entries by others still unread after the page. */
  remaining: number;
}

export interface ReadOptions {
  /** Most entries. Default: inboxDefaults.read.limit. */
  limit?: number;
  /** Most characters of text. A longer entry comes alone, cut. Default: inboxDefaults.read.maxChars. */
  maxChars?: number;
  /** Do not move `seen` (the caller commits it with `seen` once delivered). */
  peek?: boolean;
}

export interface EarlierOptions {
  /** Entries before this seq; default the reader's `seen` + 1 (what was read). */
  before?: number;
  /** Most entries. Default: inboxDefaults.earlier.limit. */
  limit?: number;
  /** Most characters of text. A longer entry comes alone, cut. Default: inboxDefaults.earlier.maxChars. */
  maxChars?: number;
}

/** A page of history going back: the newest that fit, oldest first. */
export interface EarlierPage {
  stream: string;
  entries: ViewEntry[];
  /** The first seq in the page: pass it as `before` for the page before. */
  from: number;
  /** Entries before the page. */
  more: number;
}

/** A page of the change log: every stream, in rev order. */
export interface Changes {
  entries: Entry[];
  /** The last rev in the page (or `after` when it is empty): pass it as the next `after`. */
  through: number;
}

/** An entry whose content is still here, and how far sending it got. */
export interface Kept {
  entry: Entry;
  /** One per outside chat it goes to; none: it stays in the record. */
  deliveries: Delivery[];
}

export interface KeptOptions {
  /** Entries with rev greater than this; default 0. */
  after?: number;
  /** Default: inboxDefaults.kept.limit. */
  limit?: number;
}

export interface ConsumeOptions {
  /** Where a consumer the store has no position for starts; `now`: only what comes next. Default: inboxDefaults.consume.from. */
  from?: "now" | "start";
  /** How often to look for entries without being told (other processes, retries). Default: inboxDefaults.consume.everyMs. */
  everyMs?: number;
  /** Failures in a row on one entry before it is skipped. Default: inboxDefaults.consume.maxFailures. */
  maxFailures?: number;
  /** A handler failed (`skipped`: it will not be retried). */
  onError?: (error: unknown, entry: Entry, skipped: boolean) => void;
}

export interface Consumer {
  /** Resolves once the consumer has caught up with what was there when it started. */
  ready: Promise<void>;
  close(): void;
}

export interface DoneOptions {
  /** Done up to this entry; default the stream's last. */
  through?: number;
  /** Default: `answered` with an `answer`, else none. */
  reason?: DoneReason;
  /** The entry that answered what was waiting (`inbox:entry/<id>`), in any stream the reader is in. */
  answer?: string;
}

/** An entry as it reads now (edits folded in, however late they came), with the replies to it, oldest first, read the same way. */
export interface Exchange {
  entry: ViewEntry;
  replies: ViewEntry[];
}

/**
 * Which entries are in a set the inbox keeps (`Inbox.marked`), by what the
 * record says of each. It is asked again whenever the entry is changed or
 * answered, and when a change or an answer is forgotten, so it goes by
 * nothing else: not who is in the stream, no clock. It runs in
 * a transaction: it must not call the inbox, and must not throw.
 */
export interface MarkRule {
  /** The set is kept under this name. A rule that changed takes another. */
  name: string;
  /** Whether an entry can be in the set at all, by what it was written as: one that cannot is not looked at again, whatever it is changed to. Most of a record is told apart by this alone. Of a wiped one that was changed, it is asked with what the change says; one that says nothing is in no set. */
  may(entry: Entry): boolean;
  /** Asked only of an entry that `may` said yes to. */
  has(at: Exchange): boolean;
}

export interface Marked extends Exchange {
  stream: StreamState;
}

export interface SyncOptions {
  /** Most deliveries taken. Default: inboxDefaults.sync.limit. */
  limit?: number;
  /**
   * Whose reading the other sides are told of (`Bridge.read`): as this
   * member's `seen` moves, up to the last message that came from there.
   * Default: nobody's.
   */
  reader?: string;
}

export interface SyncResult {
  sent: number;
  retried: number;
  failed: number;
}

export type InboxEvent =
  | {
      kind: "appended";
      entry: Entry;
      stream: StreamState;
      /** Members other than the author whose `seen` is now behind. */
      behind: string[];
    }
  /** A reader's `seen` moved forward other than by writing: it read, was given the entries, or its receipt came. */
  | { kind: "seen"; reader: string; stream: string; seen: number }
  /** A bridge says how its other side is doing (`stream`: bound to the target; null: none). Never recorded. */
  | {
      kind: "status";
      bridge: string;
      target: BridgeTarget;
      stream: string | null;
      state: BridgeState;
    }
  | { kind: "synced"; delivery: Delivery }
  | { kind: "sync_failed"; delivery: Delivery };

type Appended = Extract<InboxEvent, { kind: "appended" }>;

/** A stream for an inbound chat that has none; null: none here. */
export type Route = (
  input: IngestInput,
) => Stream | null | Promise<Stream | null>;

/**
 * Hooks for what comes through one port, asked before the inbox's own;
 * null leaves it to those. So whoever runs a bridge (an agent) can know its
 * people without speaking for everyone who shares the inbox.
 */
export interface PortHooks {
  identify?: Identify;
  route?: Route;
  /** The member the bridge's account speaks for there: what names that account mentions it (`IngestInput.mentionsSelf`). */
  self?: string;
}

export interface InboxOptions {
  store: InboxStore;
  awaits?: Awaits;
  /** A stream for an inbound chat that has none. Null, or no hook: what comes from there is ignored. */
  route?: Route;
  /**
   * Who an identity a bridge reports is here. Asked before anything else is
   * done with what the bridge brought (`route` gets the member), and for
   * read receipts. Default: the identity is the member.
   */
  identify?: Identify;
  /** Where entries are sent. Default: `defaultDeliver`. */
  deliver?: Deliver;
  now?: () => string;
  /** New entry ids; default random. */
  id?: () => string;
  /** Waits between sync attempts (ms); the last repeats. Default: inboxDefaults.inbox.backoff. */
  backoff?: readonly number[];
  /** Attempts before a delivery fails. Default: inboxDefaults.inbox.maxAttempts. */
  maxAttempts?: number;
  /** Quick replies an entry offers in bridges (`OutPart.actions`), from its body. */
  actions?: (entry: Entry) => OutAction[] | undefined;
  /**
   * Poll the change log this often (ms) while anything listens, so `on`
   * also hears entries other processes write. Default: no polling (one
   * process).
   */
  pollMs?: number;
}

export interface Inbox {
  saveStream(stream: Stream): Promise<void>;
  stream(id: string): Promise<StreamState | null>;
  /** Every stream `member` is in. */
  streams(member: string): Promise<StreamState[]>;
  /** `identified`: the author is a member already, known by other means (a token), so `identify` is not asked. */
  ingest(
    input: IngestInput,
    options?: { identified?: boolean },
  ): Promise<IngestResult>;
  /** An entry by its id in an outside chat; null: not known. */
  find(at: {
    bridge: string;
    chat: string;
    externalId: string;
  }): Promise<Entry | null>;
  /** An entry's ids in outside chats: where it came from, and where it was sent (its parts in order). */
  refs(stream: string, seq: number): Promise<ExternalRef[]>;
  /** The stream bound to an outside chat (and thread); null: none. */
  bound(binding: Binding): Promise<string | null>;
  /** What a bridge's `connect` gets: this inbox, for the bridge with this id. `kv`: where it keeps its own place (the host's). `runBridges` calls it. */
  port(
    bridge: string,
    options: { kv: BridgeKv; secrets?: BridgeKv } & PortHooks,
  ): BridgePort;
  append(
    stream: string,
    input: AppendInput,
    options?: AppendOptions,
  ): Promise<AppendResult>;
  /** An entry by id, as seen in its stream. */
  get(id: string): Promise<(ViewEntry & { stream: string }) | null>;
  /** An entry and the replies to it, wherever in the stream they are: found by an index. Null: no such entry, or one that changes another (it is part of that one). */
  about(stream: string, seq: number): Promise<Exchange | null>;
  /**
   * The entries `rule` is for, of one stream or of every stream `member` is
   * in, however old: oldest first. They are kept as a set of seqs in the
   * store, brought up to date here from the change log (so by whoever wrote
   * it, in any process), and read from the record each time. The first call
   * for a rule goes through the whole record, once; later ones through what
   * was written since the last.
   */
  marked(
    rule: MarkRule,
    of: { stream: string } | { member: string },
  ): Promise<Marked[]>;
  /** The stream as people browse it: oldest first, edits folded in. With `before` only, the newest `limit` before it. */
  history(
    stream: string,
    options: { after?: number; before?: number; limit: number },
  ): Promise<ViewEntry[]>;
  list(reader: string): Promise<InboxItem[]>;
  read(reader: string, stream: string, options?: ReadOptions): Promise<Page>;
  /** Page back through a stream the reader is in; moves nothing. */
  earlier(
    reader: string,
    stream: string,
    options?: EarlierOptions,
  ): Promise<EarlierPage>;
  cursor(reader: string, stream: string): Promise<Cursor>;
  /** Move `seen` (and `told`) forward; never back. */
  seen(reader: string, stream: string, upTo: number): Promise<void>;
  /**
   * Take back a `seen` whose content never got to the reader: entries from
   * `from` on are unread, and untold, again. What the reader marked done
   * stays so. Nobody is told: a read receipt that went out is not recalled.
   */
  unseen(reader: string, stream: string, from: number): Promise<void>;
  /** Move `told` forward. */
  tell(reader: string, stream: string, upTo: number): Promise<void>;
  /** Mark the stream done (and read) up to its last entry, or `through` one; never back. Why, and what answered, is kept with the position. */
  done(reader: string, stream: string, options?: DoneOptions): Promise<void>;
  /** Send what is due to the bridges given (others' deliveries wait). `limit` default: inboxDefaults.sync.limit. */
  sync(bridges: readonly Bridge[], options?: SyncOptions): Promise<SyncResult>;
  on(listener: (event: InboxEvent) => void): () => void;
  /** The whole record in rev order, for the host (not a reader's view: no membership check). `limit` default: inboxDefaults.changes.limit. */
  changes(options?: { after?: number; limit?: number }): Promise<Changes>;
  /** The last rev written. */
  head(): Promise<number>;
  /** A consumer's position (`consume`): the last rev it handled; null: none of that name. */
  position(consumer: string): Promise<number | null>;
  /** What was not wiped, in rev order, with where it was sent: what the host goes by to say what may be forgotten. */
  kept(options?: KeptOptions): Promise<Kept[]>;
  /**
   * Forget what an entry says: its text, attachments, refs and data. Its place,
   * ids and deliveries stay, so it still comes by in `changes` (marked
   * `wiped`), is still taken only once, and can still be changed or
   * answered. No new rev: nobody is told. False: it is not there, or is still
   * to be sent somewhere (a pending delivery), and nothing was done.
   */
  wipe(stream: string, seq: number): Promise<boolean>;
  /**
   * Drop the entries wiped before this time, with their outside ids and
   * deliveries: from then on the same message sent again is a new one, and a
   * change to it is unknown. One that an entry not yet wiped changes is
   * kept. How many went.
   */
  purge(options: { wipedBefore: string }): Promise<number>;
  /** Drop a stream and all that is in it; the outside chats are not told. Nothing happens when there is none. */
  removeStream(id: string): Promise<void>;
  /**
   * This bridge is gone from every stream: its bindings are removed, and what was
   * still to be sent through it fails with `reason`.
   */
  unbind(bridge: string, reason: string): Promise<void>;
  /**
   * Hands `use` those of `uris` that are an attachment of no entry here (a
   * wiped one has none), to delete their bytes: no entry is written until it
   * returns, so none can come to name them meanwhile. It must be quick, and it
   * runs in the transaction: what it must not use is as for `Deliver`.
   */
  unattached<T>(
    uris: readonly string[],
    use: (free: string[]) => T | Promise<T>,
  ): Promise<T>;
  /**
   * Hand every entry to `handler`, in rev order, at least once: the position
   * moves after the handler returns, and is kept under `name` in the store.
   * A handler that throws is retried later. Handlers must be idempotent, and
   * two processes consuming one name both get every entry. A name that starts
   * with `mark:` throws: those are the places of `marked`'s sets.
   */
  consume(
    name: string,
    handler: (entry: Entry) => Promise<void> | void,
    options?: ConsumeOptions,
  ): Consumer;
}

const ENTRY_PREFIX = ref.entry("");
const entryId = (at: string) =>
  at.startsWith(ENTRY_PREFIX) ? at.slice(ENTRY_PREFIX.length) : at;

/** After every `nextAt`. */
const END_OF_TIME = "9999-12-31T23:59:59.999Z";
const EDIT_SCAN = 1000;
/** Entries a set of marks is brought forward by in one transaction. */
const MARK_PAGE = 200;
/** Before a set's name: its place in the log, and the marks of what waits to be looked at again (`forgotten`). */
const MARK_PLACE = "mark:";
/** Before a set's name: the marks of what is in it. Every key has one of the two, so no name of a set makes one of another's. */
const MARK_SET = "set:";
/** Most that may wait in a set. */
const MARKS_WAITING = 500;
/** Entries looked back through for the last one a receipt can name. */
const RECEIPT_SCAN = 200;
/** Receipts kept for parts whose ids are not stored yet. */
const EARLY_RECEIPTS = 200;

const randomId = () =>
  `e${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

const sameBody = (a: EntryBody, b: EntryBody) =>
  JSON.stringify(a) === JSON.stringify(b);

/** `Wiped.hash`. With the id, so that equal texts do not show as equal. */
async function hashOf(id: string, text: string): Promise<string> {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${id}\n${text}`),
  );
  return [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Whether the entry said this, also when it was wiped. */
const said = async (e: Entry, text: string) =>
  e.wiped ? e.wiped.hash === (await hashOf(e.id, text)) : e.body.text === text;

/** The position that says how far a reader's reading was told at one binding. */
const readPosition = (reader: string, stream: string, b: Binding) =>
  `read:${JSON.stringify([reader, stream, b.bridge, b.chat, b.thread ?? null])}`;

export function createInbox(options: InboxOptions): Inbox {
  const { store } = options;
  const awaits = options.awaits ?? defaultAwaits;
  const deliver = options.deliver ?? defaultDeliver;
  const now = options.now ?? (() => new Date().toISOString());
  const newId = options.id ?? randomId;
  const backoff = options.backoff ?? inboxDefaults.inbox.backoff;
  const maxAttempts = options.maxAttempts ?? inboxDefaults.inbox.maxAttempts;
  const listeners = new Set<(e: InboxEvent) => void>();
  const pollMs = options.pollMs;
  /** Polling: the rev up to which `appended` was emitted, and revs this process emitted after it. */
  let tail: number | null = null;
  const mine = new Set<number>();
  let poller: ReturnType<typeof setInterval> | null = null;
  let polling = false;

  const emit = (events: InboxEvent[]) => {
    for (const e of events) {
      if (poller && e.kind === "appended") mine.add(e.entry.rev);
      for (const l of listeners) l(e);
    }
  };

  /** Emit what other processes appended since `tail`. */
  async function poll() {
    if (polling || listeners.size === 0) return;
    polling = true;
    try {
      if (tail === null) {
        tail = await store.transaction((tx) => tx.head());
        return;
      }
      for (;;) {
        const from = tail;
        const events = await store.transaction(async (tx) => {
          const out: Appended[] = [];
          const page = await tx.changes(from, 200);
          for (const entry of page) {
            if (mine.has(entry.rev)) continue;
            const st = await tx.stream(entry.stream);
            if (!st) continue;
            const behind: string[] = [];
            for (const m of st.members) {
              if (m.id === entry.author.id) continue;
              const c = await tx.cursor(m.id, st.id);
              if ((c?.seen ?? 0) < entry.seq) behind.push(m.id);
            }
            out.push({ kind: "appended", entry, stream: st, behind });
          }
          return { out, last: page.at(-1)?.rev };
        });
        if (events.last === undefined) break;
        tail = events.last;
        for (const r of mine) if (r <= events.last) mine.delete(r);
        for (const e of events.out) for (const l of listeners) l(e);
      }
    } finally {
      polling = false;
    }
  }

  const report = () => undefined;

  function on(listener: (event: InboxEvent) => void): () => void {
    listeners.add(listener);
    if (pollMs !== undefined && !poller) {
      poller = setInterval(() => void poll().catch(report), pollMs);
      (poller as { unref?: () => void }).unref?.();
      void poll().catch(report);
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && poller) {
        clearInterval(poller);
        poller = null;
        tail = null;
        mine.clear();
      }
    };
  }

  /** The `seen` event when a cursor's `seen` moved. */
  const moved = (before: Cursor, after: Cursor): InboxEvent[] =>
    after.seen > before.seen
      ? [
          {
            kind: "seen",
            reader: after.reader,
            stream: after.stream,
            seen: after.seen,
          },
        ]
      : [];

  /**
   * Receipts for messages not known yet, by (bridge, chat, external id): a
   * receipt can come before the send that made its message has stored the
   * id. They are taken when it does.
   */
  const early = new Map<string, Set<string>>();
  const receiptKey = (bridge: string, chat: string, externalId: string) =>
    JSON.stringify([bridge, chat, externalId]);

  /** The member an identity a bridge reports is; null: the identity itself. */
  const identified = async (
    at: BridgeTarget & { bridge: string },
    who: Pick<Identity, "id" | "kind" | "name">,
    hooks: PortHooks = {},
  ): Promise<Member | null> => {
    const reported: Identity = {
      bridge: at.bridge,
      chat: at.chat,
      ...(at.thread === undefined ? {} : { thread: at.thread }),
      id: who.id,
      ...(who.kind === undefined ? {} : { kind: who.kind }),
      ...(who.name === undefined ? {} : { name: who.name }),
    };
    return (
      (await hooks.identify?.(reported)) ??
      (await options.identify?.(reported)) ??
      null
    );
  };

  /** `by` read up to an outside message: move its `seen`. */
  async function receipt(
    bridge: string,
    chat: string,
    externalId: string,
    by: string,
  ) {
    const events = await store.transaction(async (tx) => {
      const r = await tx.external(bridge, chat, externalId);
      if (!r) {
        const key = receiptKey(bridge, chat, externalId);
        const readers = early.get(key) ?? new Set<string>();
        early.set(key, readers.add(by));
        if (early.size > EARLY_RECEIPTS)
          early.delete(early.keys().next().value as string);
        return [];
      }
      const st = await tx.lock(r.stream);
      if (!st?.members.some((m) => m.id === by)) return [];
      const c = (await tx.cursor(by, r.stream)) ?? zero(by, r.stream);
      if (r.seq <= c.seen) return [];
      const next = { ...c, seen: r.seq, told: Math.max(c.told, r.seq) };
      await tx.saveCursor(next);
      return moved(c, next);
    });
    emit(events);
  }

  const zero = (reader: string, stream: string): Cursor => ({
    reader,
    stream,
    seen: 0,
    told: 0,
    done: 0,
  });

  async function member(tx: InboxTx, id: string, who: string) {
    const st = await tx.stream(id);
    if (!st) throw new InboxError("not_found", `no stream ${id}`);
    if (!st.members.some((m) => m.id === who))
      throw new InboxError("not_member", `${who} is not a member of ${id}`);
    return st;
  }

  /** An entry by its ref (`inbox:entry/<id>`), in a stream the reader is in; null: none such for it. */
  async function readable(tx: InboxTx, reader: string, at: string) {
    const e = await tx.byId(entryId(at));
    const st = e && (await tx.stream(e.stream));
    return st?.members.some((m) => m.id === reader) ? e : null;
  }

  /** Of the chats a change is to go to, those that have the message it changes. */
  async function having(
    tx: InboxTx,
    stream: string,
    target: number,
    to: readonly Binding[],
  ) {
    const there = [
      ...(await tx.externalsOf(stream, target)),
      ...(await tx.deliveries(stream, target)),
    ];
    return to.filter((b) =>
      there.some((t) => t.bridge === b.bridge && t.chat === b.chat),
    );
  }

  /** Insert at the next seq; deliveries to `named`, else to where `deliver` says; the author's cursor follows when it was current. */
  async function write(
    tx: InboxTx,
    st: StreamState,
    entry: Omit<Entry, "seq" | "stream" | "rev">,
    from: Binding | null,
    named?: readonly Binding[],
  ): Promise<Appended> {
    const prev = st.seq;
    const full: Entry = {
      ...entry,
      stream: st.id,
      seq: prev + 1,
      rev: await tx.nextRev(),
    };
    await tx.insert(full);
    let to =
      named ??
      (await deliver({
        entry: full,
        stream: st,
        from,
        recent: (limit) =>
          tx.entries(st.id, { before: full.seq, limit, desc: true }),
      }));
    if (
      full.target !== undefined &&
      (full.kind === "edit" || full.kind === "retract")
    )
      to = await having(tx, st.id, full.target, to);
    for (const [i, b] of to.entries()) {
      // Named twice is sent once.
      if (to.findIndex((x) => sameBinding(x, b)) < i) continue;
      const d: Delivery = {
        stream: st.id,
        seq: full.seq,
        bridge: b.bridge,
        chat: b.chat,
        state: "pending",
        externalIds: [],
        attempts: 0,
        // Not `full.at`: another clock wrote that.
        nextAt: now(),
      };
      if (b.thread !== undefined) d.thread = b.thread;
      await tx.addDelivery(d);
    }
    const c =
      (await tx.cursor(full.author.id, st.id)) ?? zero(full.author.id, st.id);
    if (c.seen >= prev)
      await tx.saveCursor({
        ...c,
        seen: full.seq,
        told: Math.max(c.told, full.seq),
      });
    const behind: string[] = [];
    for (const m of st.members) {
      if (m.id === full.author.id) continue;
      const mc = await tx.cursor(m.id, st.id);
      if ((mc?.seen ?? 0) < full.seq) behind.push(m.id);
    }
    return {
      kind: "appended",
      entry: full,
      stream: { ...st, seq: full.seq, lastAt: full.at },
      behind,
    };
  }

  async function bump(
    reader: string,
    stream: string,
    f: (c: Cursor, seq: number) => Cursor,
  ) {
    const events = await store.transaction(async (tx) => {
      const st = await member(tx, stream, reader);
      const c = (await tx.cursor(reader, stream)) ?? zero(reader, stream);
      const next = f(c, st.seq);
      await tx.saveCursor(next);
      return moved(c, next);
    });
    emit(events);
  }

  /** A span of entries, oldest first, with later edits and retracts of it folded in. */
  async function fold(
    tx: InboxTx,
    stream: string,
    span: readonly Entry[],
  ): Promise<ViewEntry[]> {
    const last = span.at(-1)?.seq;
    if (last === undefined) return [];
    const first = span[0]?.seq ?? last;
    const changes: Entry[] = [];
    let after = last;
    for (let scanned = 0; scanned < EDIT_SCAN; ) {
      const batch = await tx.entries(stream, { after, limit: 200 });
      if (batch.length === 0) break;
      for (const x of batch)
        if (x.target !== undefined && x.target >= first && x.target <= last)
          changes.push(x);
      after = batch.at(-1)?.seq ?? after;
      scanned += batch.length;
    }
    return project([...span, ...changes]).filter((v) => v.seq <= last);
  }

  const changes = (e: Entry): e is Entry & { target: number } =>
    (e.kind === "edit" || e.kind === "retract") && e.target !== undefined;

  async function exchange(
    tx: InboxTx,
    stream: string,
    seq: number,
  ): Promise<Exchange | null> {
    const e = await tx.entry(stream, seq);
    if (!e || changes(e)) return null;
    const near = await tx.about(stream, seq);
    const now = (of: Entry, about: readonly Entry[]) =>
      project([
        of,
        ...about.filter((x) => changes(x) && x.target === of.seq),
      ])[0] ?? view(of);
    const replies: ViewEntry[] = [];
    for (const r of near)
      if (r.replyTo === seq && !changes(r))
        replies.push(now(r, await tx.about(stream, r.seq)));
    return { entry: now(e, near), replies };
  }

  /** An entry of a rule's set, as it reads now; null: it is not in it. `has` is asked only of what `may` lets by. */
  async function holds(
    tx: InboxTx,
    rule: MarkRule,
    stream: string,
    seq: number,
  ): Promise<Exchange | null> {
    const e = await tx.entry(stream, seq);
    if (!e || changes(e) || !(e.wiped || rule.may(e))) return null;
    const at = await exchange(tx, stream, seq);
    if (!at) return null;
    if (e.wiped) {
      // What it was written as is gone. What a change made of it stands for that.
      if (at.entry.wiped) return null;
      const { wiped: _, ...rest } = e;
      const { text, data, attachments, refs } = at.entry;
      const body: EntryBody = {
        text,
        ...(data ? { data } : {}),
        ...(attachments ? { attachments } : {}),
        ...(refs ? { refs } : {}),
      };
      if (!rule.may({ ...rest, body })) return null;
    }
    return rule.has(at) ? at : null;
  }

  /** Bring a rule's marks forward by a page of the log; false: there is more. */
  async function markOn(tx: InboxTx, rule: MarkRule): Promise<boolean> {
    const name = MARK_PLACE + rule.name;
    const set = MARK_SET + rule.name;
    const place = async () => (await tx.position(name)) ?? 0;
    if (
      (await place()) >= (await tx.head()) &&
      (await tx.marked(name)).length === 0
    )
      return true;
    // One at a time, and no entry meanwhile: an older look at an entry must not be written over a newer.
    await tx.holdLog();
    const from = await place();
    const page = await tx.changes(from, MARK_PAGE);
    const touched = new Map<string, Set<number>>();
    const touch = (e: Entry | null) => {
      if (!e || changes(e) || !(e.wiped || rule.may(e))) return;
      const seqs = touched.get(e.stream) ?? new Set<number>();
      touched.set(e.stream, seqs.add(e.seq));
    };
    for (const e of page) {
      touch(e);
      const of = changes(e) ? await tx.entry(e.stream, e.target) : e;
      if (of !== e) touch(of);
      // With a reply that says something else now, too.
      if (of?.replyTo !== undefined)
        touch(await tx.entry(e.stream, of.replyTo));
    }
    for (const [id, seqs] of touched)
      for (const seq of seqs)
        await tx.mark(set, id, seq, (await holds(tx, rule, id, seq)) !== null);
    const more = page.length === MARK_PAGE;
    // At the end it is the head: the last entries may have been purged.
    await tx.savePosition(
      name,
      more ? (page.at(-1) as Entry).rev : await tx.head(),
    );
    const again = await tx.marked(name);
    for (const { stream, seq } of again.slice(0, MARK_PAGE)) {
      await tx.mark(name, stream, seq, false);
      await tx.mark(
        set,
        stream,
        seq,
        (await holds(tx, rule, stream, seq)) !== null,
      );
    }
    return !more && again.length <= MARK_PAGE;
  }

  /**
   * What these said is forgotten, which the log does not tell: what they
   * answered or changed may be in a set again. For each set it is noted, to
   * be looked at when the set is next asked for. A set that has too many
   * waiting, as one nobody asks for any more has in time, is let go: asked
   * for again, it is made anew from the record.
   */
  async function forgotten(tx: InboxTx, gone: readonly Purged[]) {
    const about = gone.filter(
      (e) => e.replyTo !== undefined || e.target !== undefined,
    );
    if (about.length === 0) return;
    // As in `markOn`: not while a set is brought forward from what it was.
    await tx.holdLog();
    const places = await tx.positions(MARK_PLACE);
    if (places.length === 0) return;
    const again = new Map<string, { stream: string; seq: number }>();
    const note = async (stream: string, seq: number | undefined) => {
      const e = seq === undefined ? null : await tx.entry(stream, seq);
      if (e && !changes(e))
        again.set(JSON.stringify([stream, e.seq]), { stream, seq: e.seq });
      return e;
    };
    for (const e of about) {
      const of = await note(e.stream, e.target);
      await note(e.stream, e.target === undefined ? e.replyTo : of?.replyTo);
    }
    if (again.size === 0) return;
    for (const place of places) {
      const waiting = await tx.marked(place);
      if (waiting.length + again.size <= MARKS_WAITING) {
        for (const { stream, seq } of again.values())
          await tx.mark(place, stream, seq, true);
        continue;
      }
      for (const m of waiting) await tx.mark(place, m.stream, m.seq, false);
      const set = MARK_SET + place.slice(MARK_PLACE.length);
      for (const m of await tx.marked(set))
        await tx.mark(set, m.stream, m.seq, false);
      await tx.removePosition(place);
    }
  }

  async function readPage(
    tx: InboxTx,
    reader: string,
    stream: string,
    opts: ReadOptions,
  ): Promise<{ page: Page; events: InboxEvent[] }> {
    await member(tx, stream, reader);
    const limit = opts.limit ?? inboxDefaults.read.limit;
    const maxChars = opts.maxChars ?? inboxDefaults.read.maxChars;
    const c = (await tx.cursor(reader, stream)) ?? zero(reader, stream);
    const raw = await tx.entries(stream, { after: c.seen, limit });
    const taken: Entry[] = [];
    let chars = 0;
    for (const e of raw) {
      const n = e.body.text.length;
      if (taken.length > 0 && chars + n > maxChars) break;
      taken.push(e);
      chars += n;
    }
    const entries = project(taken);
    const first = entries[0];
    if (taken.length === 1 && first && first.text.length > maxChars) {
      first.text = first.text.slice(0, maxChars);
      first.cut = true;
    }
    const through = taken.at(-1)?.seq ?? c.seen;
    const remaining = await tx.count(stream, through, reader);
    const events: InboxEvent[] = [];
    if (!opts.peek && through > c.seen) {
      const next = { ...c, seen: through, told: Math.max(c.told, through) };
      await tx.saveCursor(next);
      events.push(...moved(c, next));
    }
    return { page: { stream, entries, through, remaining }, events };
  }

  async function item(
    tx: InboxTx,
    reader: string,
    id: string,
  ): Promise<InboxItem | null> {
    const st = await tx.stream(id);
    if (!st) return null;
    const c = (await tx.cursor(reader, id)) ?? zero(reader, id);
    const settle = st.settle ?? inboxDefaults.stream.settle;
    const unread = await tx.count(id, c.seen, reader);
    const open = settle === "done" && (await tx.count(id, c.done, reader)) > 0;
    // Read, but neither answered nor marked done: the newest of them.
    const settled =
      c.seen > c.done ? Math.max(c.done, await tx.lastBy(id, reader)) : c.seen;
    const read =
      settled < c.seen
        ? (
            await tx.entries(id, {
              after: settled,
              before: c.seen + 1,
              limit: 200,
              desc: true,
            })
          )
            .reverse()
            .filter((e) => e.author.id !== reader)
        : [];
    // Taken back, a message needs no answer.
    const gone = new Set(
      read.map((e) => (e.kind === "retract" ? e.target : undefined)),
    );
    if (unread === 0 && !open && read.length === 0) return null;
    const recent = (await tx.entries(id, { after: c.seen, limit: 200 })).filter(
      (e) => e.author.id !== reader,
    );
    const replied = new Map<number, Entry | null>();
    for (const e of [...read, ...recent])
      if (e.replyTo !== undefined && !replied.has(e.replyTo))
        replied.set(e.replyTo, await tx.entry(id, e.replyTo));
    const waits = (e: Entry) =>
      awaits(
        e,
        st,
        reader,
        e.replyTo === undefined
          ? undefined
          : (replied.get(e.replyTo) ?? undefined),
      );
    const fresh = recent.filter(waits);
    const waitingOn = [
      ...read.filter((e) => !gone.has(e.seq) && waits(e)),
      ...fresh,
    ];
    if (unread === 0 && !open && waitingOn.length === 0) return null;
    let latest = recent.at(-1);
    if (!latest)
      latest = (
        await tx.entries(id, { after: c.done, limit: 50, desc: true })
      ).find((e) => e.author.id !== reader);
    const it: InboxItem = {
      stream: id,
      ref: ref.stream(id),
      kind: st.kind,
      settle,
      unread,
      untold: await tx.count(id, Math.max(c.told, c.seen), reader),
      waiting: waitingOn.length,
      waitingBy: byKind(waitingOn),
      waitingUnread: fresh.length,
      waitingUnreadBy: byKind(fresh),
      waitingUnreadAs: byWake(fresh),
      waitingUnreadPlainBy: byKind(fresh.filter((e) => e.wake === undefined)),
      messagesBy: byKind(recent.filter((e) => e.kind === "message")),
      mentionsYou: recent.some((e) => e.mentions?.includes(reader)),
      newestAt: st.lastAt,
      seq: st.seq,
      seen: c.seen,
    };
    if (st.title !== undefined) it.title = st.title;
    const since = waitingOn[0]?.at;
    if (since) it.waitingSince = since;
    const freshSince = fresh[0]?.at;
    if (freshSince) it.waitingUnreadSince = freshSince;
    if (latest)
      it.latest = {
        author: latest.author,
        kind: latest.kind,
        text: preview(latest.body.text),
        at: latest.at,
        ...(latest.via === undefined ? {} : { via: latest.via }),
        ...(latest.body.data ? { data: latest.body.data } : {}),
      };
    return it;
  }

  async function sendOne(
    d: Delivery,
    bridge: Bridge,
  ): Promise<"sent" | "retried" | "failed" | "waiting"> {
    /** The delivery as it is now: another sync, `unbind` or `removeStream` may have been at it. */
    const current = async (tx: InboxTx) =>
      (await tx.deliveries(d.stream, d.seq)).find(
        (x) => x.bridge === d.bridge && x.chat === d.chat,
      );
    const prep = await store.transaction(async (tx) => {
      if ((await current(tx))?.state !== "pending") return null;
      if (await tx.pendingBefore(d.stream, d.bridge, d.chat, d.seq))
        return null;
      const entry = await tx.entry(d.stream, d.seq);
      if (!entry) return { entry: null, reply: undefined, targets: [] };
      const chatRefs = async (seq: number) =>
        (await tx.externalsOf(d.stream, seq)).filter(
          (r) => r.bridge === d.bridge && r.chat === d.chat,
        );
      const reply =
        entry.replyTo === undefined
          ? undefined
          : (await chatRefs(entry.replyTo))[0]?.externalId;
      const targets =
        entry.target === undefined
          ? []
          : (await chatRefs(entry.target)).map((r) => r.externalId);
      return { entry, reply, targets };
    });
    if (prep === null) return "waiting";
    const target: BridgeTarget = { chat: d.chat };
    if (d.thread !== undefined) target.thread = d.thread;
    /**
     * Null: nothing was changed. What was settled meanwhile stands, but for
     * what did get there: that is so whatever was said of it.
     */
    const settle = (patch: Partial<Delivery>) =>
      store.transaction(async (tx) => {
        const next: Delivery = { ...d, ...patch };
        if (!(await tx.lock(d.stream))) return null;
        const at = await current(tx);
        if (!at || (at.state !== "pending" && next.state !== "done"))
          return null;
        await tx.saveDelivery(next);
        return next;
      });
    const fail = async (reason: string) => {
      const next = await settle({ state: "failed", reason });
      if (!next) return "waiting" as const;
      emit([{ kind: "sync_failed", delivery: next }]);
      return "failed" as const;
    };
    const sent = async (patch: Partial<Delivery>) => {
      const next = await settle({
        ...patch,
        state: "done",
        attempts: d.attempts + 1,
      });
      if (next) emit([{ kind: "synced", delivery: next }]);
      return next ? ("sent" as const) : ("waiting" as const);
    };
    const { entry } = prep;
    if (!entry) return fail("no_entry");
    try {
      if (entry.kind === "edit" || entry.kind === "retract") {
        if (prep.targets.length === 0) return fail("no_target");
        if (entry.kind === "edit") {
          if (!bridge.edit) return fail("unsupported");
          const parts = splitText(entry.body.text, bridge.limits.maxChars).map(
            (text): OutPart => ({ text }),
          );
          if (options.actions && parts[0])
            parts[0].actions = options.actions(entry) ?? [];
          await bridge.edit(target, prep.targets, parts);
        } else {
          if (!bridge.retract) return fail("unsupported");
          await bridge.retract(target, prep.targets);
        }
        return sent({ externalIds: prep.targets });
      }
      const texts = splitText(entry.body.text, bridge.limits.maxChars);
      const ids = [...d.externalIds];
      for (let i = ids.length; i < texts.length; i++) {
        const part: OutPart = { text: texts[i] as string };
        if (i === 0 && entry.body.attachments?.length)
          part.attachments = entry.body.attachments;
        if (i === 0 && prep.reply !== undefined) part.replyTo = prep.reply;
        const actions = i === 0 ? options.actions?.(entry) : undefined;
        if (actions?.length) part.actions = actions;
        const { externalId } = await bridge.send(target, part, {
          key: `${entry.id}:${i}`,
        });
        ids.push(externalId);
        const progress: Delivery = { ...d, externalIds: [...ids] };
        const state = await store.transaction(async (tx) => {
          if (!(await tx.lock(d.stream))) return undefined;
          const at = await current(tx);
          if (!at) return undefined;
          // The part is there, whatever became of the delivery meanwhile.
          await tx.saveDelivery({ ...at, externalIds: progress.externalIds });
          // Known already when two syncs sent it at once and the bridge knew the key.
          const known = await tx.external(d.bridge, d.chat, externalId);
          if (known?.stream === d.stream && known.seq === d.seq)
            return at.state;
          await tx.addExternal({
            bridge: d.bridge,
            chat: d.chat,
            externalId,
            stream: d.stream,
            seq: d.seq,
          });
          return at.state;
        });
        d = progress;
        const key = receiptKey(d.bridge, d.chat, externalId);
        const readers = early.get(key);
        early.delete(key);
        for (const by of readers ?? [])
          await receipt(d.bridge, d.chat, externalId, by);
        // No longer to be sent, and not all of it is there: the rest is not sent.
        if (!state || (state === "failed" && ids.length < texts.length))
          return "waiting";
      }
      return sent({});
    } catch (e) {
      const attempts = d.attempts + 1;
      const retryable = e instanceof BridgeError ? e.retryable : true;
      const reason = e instanceof Error ? e.message : String(e);
      if (!retryable || attempts >= maxAttempts) {
        d = { ...d, attempts };
        return fail(reason);
      }
      const wait =
        (e instanceof BridgeError ? e.retryAfterMs : undefined) ??
        backoff[Math.min(attempts - 1, backoff.length - 1)] ??
        60_000;
      const next = await settle({
        attempts,
        reason,
        nextAt: new Date(Date.parse(now()) + wait).toISOString(),
      });
      return next ? "retried" : "waiting";
    }
  }

  /** Receipts that failed: not again before (ms). */
  const receiptsHeld = new Map<string, number>();

  /** Tell the bridges how far `reader` read what came from them; what was told is kept, so each is told once. */
  async function tellRead(
    bridges: ReadonlyMap<string, Bridge>,
    reader: string,
  ) {
    if (![...bridges.values()].some((b) => b.read)) return;
    const owed = await store.transaction(async (tx) => {
      const out: {
        name: string;
        to: Binding;
        externalId: string;
        seq: number;
      }[] = [];
      for (const id of await tx.streamsOf(reader)) {
        const st = await tx.stream(id);
        const seen = (await tx.cursor(reader, id))?.seen ?? 0;
        if (!st || seen === 0) continue;
        for (const b of st.bindings) {
          if (!bridges.get(b.bridge)?.read) continue;
          const name = readPosition(reader, id, b);
          const told = (await tx.position(name)) ?? 0;
          if (seen <= told) continue;
          const span = await tx.entries(id, {
            after: told,
            before: seen + 1,
            limit: RECEIPT_SCAN,
            desc: true,
          });
          let last: { externalId: string; seq: number } | null = null;
          for (const e of span) {
            if (e.via !== b.bridge || e.kind !== "message") continue;
            if (e.author.id === reader) continue;
            // It came from another chat of the same bridge, and we sent it here.
            if ((await tx.deliveries(id, e.seq)).some((d) => sameBinding(d, b)))
              continue;
            const from = (await tx.externalsOf(id, e.seq)).find(
              (r) => r.bridge === b.bridge && r.chat === b.chat,
            );
            if (!from) continue;
            last = { externalId: from.externalId, seq: e.seq };
            break;
          }
          if (last) out.push({ name, to: b, ...last });
          else await tx.savePosition(name, seen);
        }
      }
      return out;
    });
    for (const { name, to, externalId, seq } of owed) {
      if ((receiptsHeld.get(name) ?? 0) > Date.parse(now())) continue;
      const target: BridgeTarget = { chat: to.chat };
      if (to.thread !== undefined) target.thread = to.thread;
      try {
        await bridges.get(to.bridge)?.read?.(target, externalId);
      } catch (e) {
        // A receipt is a courtesy: one that cannot be given is let go, and none holds up a message.
        if (!(e instanceof BridgeError) || e.retryable) {
          const wait =
            (e instanceof BridgeError ? e.retryAfterMs : undefined) ??
            backoff[0] ??
            60_000;
          receiptsHeld.set(name, Date.parse(now()) + wait);
          continue;
        }
      }
      receiptsHeld.delete(name);
      await store.transaction((tx) => tx.savePosition(name, seq));
    }
  }

  async function ingest(
    reported: IngestInput,
    opts: { identified?: boolean } & PortHooks = {},
  ): Promise<IngestResult> {
    const member = opts.identified
      ? null
      : await identified(reported, reported.author, opts);
    const { mentionsSelf, mentions: _, ...rest } = reported;
    const named = opts.identified
      ? (reported.mentions ?? [])
      : await Promise.all(
          (reported.mentions ?? []).map(
            async (id) => (await identified(reported, { id }, opts))?.id ?? id,
          ),
        );
    if (mentionsSelf && opts.self) named.push(opts.self);
    const mentions = [...new Set(named)];
    const input: IngestInput = {
      ...rest,
      author: member ?? reported.author,
      ...(mentions.length ? { mentions } : {}),
    };
    const routed =
      (await store.transaction((tx) =>
        tx.bound(input.bridge, input.chat, input.thread ?? null),
      )) === null
        ? ((await opts.route?.(input)) ??
          (await options.route?.(input)) ??
          null)
        : null;
    const events: InboxEvent[] = [];
    const result = await store.transaction(
      async (tx): Promise<IngestResult> => {
        const seen = await tx.external(
          input.bridge,
          input.chat,
          input.externalId,
        );
        if (seen) {
          const entry = await tx.entry(seen.stream, seen.seq);
          return {
            status: "duplicate",
            entry,
            same: entry !== null && (await said(entry, input.body.text)),
          };
        }
        let id = await tx.bound(input.bridge, input.chat, input.thread ?? null);
        if (id === null && routed) {
          const binding: Binding = {
            bridge: input.bridge,
            chat: input.chat,
          };
          if (input.thread !== undefined) binding.thread = input.thread;
          const has = routed.bindings.some(
            (b) =>
              b.bridge === binding.bridge &&
              b.chat === binding.chat &&
              (b.thread ?? null) === (binding.thread ?? null),
          );
          await tx.saveStream(
            has
              ? routed
              : { ...routed, bindings: [...routed.bindings, binding] },
          );
          id = routed.id;
        }
        if (id === null) return { status: "ignored", reason: "unrouted" };
        let st = await tx.lock(id);
        if (!st) return { status: "ignored", reason: "unrouted" };
        const named =
          st.title === undefined && input.chatName ? input.chatName : undefined;
        if (
          named !== undefined ||
          !st.members.some((m) => m.id === input.author.id)
        ) {
          const next = {
            ...st,
            ...(named === undefined ? {} : { title: named }),
            members: st.members.some((m) => m.id === input.author.id)
              ? st.members
              : [...st.members, input.author],
          };
          await tx.saveStream(next);
          st = next;
        }
        const local = async (externalId: string | undefined) => {
          if (externalId === undefined) return undefined;
          const r = await tx.external(input.bridge, input.chat, externalId);
          return r && r.stream === id ? r.seq : undefined;
        };
        const kind = input.kind ?? inboxDefaults.ingest.kind;
        const target = await local(input.target);
        if ((kind === "edit" || kind === "retract") && target === undefined)
          return { status: "ignored", reason: "unknown_target" };
        const replyTo = await local(input.replyTo);
        const entry: Omit<Entry, "seq" | "stream" | "rev"> = {
          id: newId(),
          author: input.author,
          at: input.at ?? now(),
          kind,
          body: input.body,
          via: input.bridge,
        };
        if (input.mentions?.length) entry.mentions = input.mentions;
        if (replyTo !== undefined) entry.replyTo = replyTo;
        if (target !== undefined) entry.target = target;
        const from: Binding = { bridge: input.bridge, chat: input.chat };
        if (input.thread !== undefined) from.thread = input.thread;
        const ev = await write(tx, st, entry, from);
        await tx.addExternal({
          bridge: input.bridge,
          chat: input.chat,
          externalId: input.externalId,
          stream: st.id,
          seq: st.seq + 1,
        });
        events.push(ev);
        return { status: "added", entry: ev.entry };
      },
    );
    emit(events);
    return result;
  }

  return {
    async saveStream(stream) {
      await store.transaction((tx) => tx.saveStream(stream));
    },

    stream: (id) => store.transaction((tx) => tx.stream(id)),

    streams: (member) =>
      store.transaction(async (tx) => {
        const out: StreamState[] = [];
        for (const id of await tx.streamsOf(member)) {
          const st = await tx.stream(id);
          if (st) out.push(st);
        }
        return out;
      }),

    ingest: (input, { identified = false } = {}) =>
      ingest(input, { identified }),

    find: (at) =>
      store.transaction(async (tx) => {
        const r = await tx.external(at.bridge, at.chat, at.externalId);
        return r ? tx.entry(r.stream, r.seq) : null;
      }),

    refs: (stream, seq) =>
      store.transaction((tx) => tx.externalsOf(stream, seq)),

    bound: (b) =>
      store.transaction((tx) => tx.bound(b.bridge, b.chat, b.thread ?? null)),

    port(bridge, { kv, secrets, ...hooks }) {
      // Statuses go out in the order they came (their streams are looked up).
      let last: Promise<unknown> = Promise.resolve();
      return {
        ingest: (input) => ingest({ ...input, bridge }, hooks),
        async read(target, externalId, by) {
          const who = await identified(
            { ...target, bridge },
            { id: by },
            hooks,
          );
          await receipt(bridge, target.chat, externalId, who?.id ?? by);
        },
        status(target, state) {
          last = last
            .then(async () => {
              const stream = await store.transaction((tx) =>
                tx.bound(bridge, target.chat, target.thread ?? null),
              );
              emit([{ kind: "status", bridge, target, stream, state }]);
            })
            .catch(report);
        },
        kv,
        ...(secrets ? { secrets } : {}),
      };
    },

    async append(stream, input, opts = {}) {
      const events: InboxEvent[] = [];
      const result = await store.transaction(
        async (tx): Promise<AppendResult> => {
          const st = await tx.lock(stream);
          if (!st) throw new InboxError("not_found", `no stream ${stream}`);
          const author = st.members.find((m) => m.id === input.author);
          if (!author)
            throw new InboxError(
              "not_member",
              `${input.author} is not a member of ${stream}`,
            );
          if (input.key !== undefined) {
            const prior = await tx.byKey(stream, input.key);
            if (prior) {
              if (
                prior.author.id === input.author &&
                (prior.wiped
                  ? await said(prior, input.body.text)
                  : sameBody(prior.body, input.body))
              )
                return { status: "duplicate", entry: prior };
              throw new InboxError(
                "conflict",
                `key ${input.key} was used for other content`,
                prior,
              );
            }
          }
          const kind = input.kind ?? inboxDefaults.append.kind;
          for (const [name, seq] of [
            ["replyTo", input.replyTo],
            ["target", input.target],
          ] as const)
            if (seq !== undefined && (seq < 1 || seq > st.seq))
              throw new InboxError(
                "invalid",
                `${name} ${seq} is not in ${stream}`,
              );
          if (
            (kind === "edit" || kind === "retract") &&
            input.target === undefined
          )
            throw new InboxError("invalid", `${kind} needs a target`);
          if (input.wake !== undefined && !WAKES.has(input.wake))
            throw new InboxError(
              "invalid",
              `wake ${String(input.wake)} is none of auto, screen, never`,
            );
          const cursor =
            (await tx.cursor(input.author, stream)) ??
            zero(input.author, stream);
          const basis = opts.basis === undefined ? cursor.seen : opts.basis;
          if (basis !== null && kind !== "event") {
            const newer = (
              await tx.entries(stream, { after: basis, limit: 200 })
            ).filter((e) => e.author.id !== input.author && e.kind !== "event");
            if (newer.length > 0) {
              const shown = await tx.entries(stream, {
                after: opts.keep ? basis : Math.min(basis, cursor.seen),
                limit: 200,
              });
              const through = shown.at(-1)?.seq ?? cursor.seen;
              if (!opts.keep && through > cursor.seen) {
                const next = {
                  ...cursor,
                  seen: through,
                  told: Math.max(cursor.told, through),
                };
                await tx.saveCursor(next);
                events.push(...moved(cursor, next));
              }
              return {
                status: "held",
                entries: project(shown).filter(
                  (e) => e.author.id !== input.author,
                ),
              };
            }
          }
          const entry: Omit<Entry, "seq" | "stream" | "rev"> = {
            id: newId(),
            author,
            at: now(),
            kind,
            body: input.body,
          };
          if (input.mentions?.length) entry.mentions = input.mentions;
          if (input.replyTo !== undefined) entry.replyTo = input.replyTo;
          if (input.target !== undefined) entry.target = input.target;
          if (input.key !== undefined) entry.key = input.key;
          if (input.wake !== undefined) entry.wake = input.wake;
          const ev = await write(tx, st, entry, null, opts.deliver);
          events.push(ev);
          return { status: "added", entry: ev.entry };
        },
      );
      emit(events);
      return result;
    },

    get: (id) =>
      store.transaction(async (tx) => {
        const e = await tx.byId(id);
        if (!e) return null;
        const later: Entry[] = [e];
        let after = e.seq;
        for (let scanned = 0; scanned < EDIT_SCAN; ) {
          const batch = await tx.entries(e.stream, { after, limit: 200 });
          if (batch.length === 0) break;
          for (const x of batch) if (x.target === e.seq) later.push(x);
          after = batch.at(-1)?.seq ?? after;
          scanned += batch.length;
        }
        const v = project(later)[0] ?? view(e);
        return { ...v, stream: e.stream };
      }),

    about: (stream, seq) =>
      store.transaction((tx) => exchange(tx, stream, seq)),

    async marked(rule, of) {
      for (;;) {
        const found = await store.transaction(async (tx) => {
          if (!(await markOn(tx, rule))) return null;
          const all = await tx.marked(MARK_SET + rule.name);
          if (all.length === 0) return [];
          const ids = new Set(
            "stream" in of ? [of.stream] : await tx.streamsOf(of.member),
          );
          const streams = new Map<string, StreamState | null>();
          const look = async (id: string, seq: number) => {
            if (!streams.has(id)) streams.set(id, await tx.stream(id));
            const stream = streams.get(id);
            const at = stream && (await holds(tx, rule, id, seq));
            return at ? { ...at, stream } : null;
          };
          const out: Marked[] = [];
          const over: { stream: string; seq: number }[] = [];
          for (const m of all) {
            if (!ids.has(m.stream)) continue;
            const at = await look(m.stream, m.seq);
            if (at) out.push(at);
            else over.push(m);
          }
          // Wiped or purged since: the log does not tell. Looked at again with the log held: it may just have been put back.
          if (over.length > 0) await tx.holdLog();
          for (const m of over)
            if (!(await look(m.stream, m.seq)))
              await tx.mark(MARK_SET + rule.name, m.stream, m.seq, false);
          return out;
        });
        if (found)
          return found.sort((a, b) =>
            a.entry.at === b.entry.at
              ? a.entry.seq - b.entry.seq
              : a.entry.at < b.entry.at
                ? -1
                : 1,
          );
        // Others get their turn between two pages.
        await new Promise((r) => setTimeout(r, 0));
      }
    },

    history: (stream, opts) =>
      store.transaction(async (tx) => {
        const back = opts.before !== undefined && opts.after === undefined;
        const span = await tx.entries(stream, {
          limit: opts.limit,
          ...(opts.after === undefined ? {} : { after: opts.after }),
          ...(opts.before === undefined ? {} : { before: opts.before }),
          ...(back ? { desc: true } : {}),
        });
        return fold(tx, stream, back ? span.reverse() : span);
      }),

    earlier: (reader, stream, opts = {}) =>
      store.transaction(async (tx) => {
        await member(tx, stream, reader);
        const c = (await tx.cursor(reader, stream)) ?? zero(reader, stream);
        const before = opts.before ?? c.seen + 1;
        const limit = opts.limit ?? inboxDefaults.earlier.limit;
        const maxChars = opts.maxChars ?? inboxDefaults.earlier.maxChars;
        const raw = await tx.entries(stream, { before, limit, desc: true });
        const taken: Entry[] = [];
        let chars = 0;
        for (const e of raw) {
          const n = e.body.text.length;
          if (taken.length > 0 && chars + n > maxChars) break;
          taken.push(e);
          chars += n;
        }
        taken.reverse();
        const entries = await fold(tx, stream, taken);
        const first = entries[0];
        if (entries.length === 1 && first && first.text.length > maxChars) {
          first.text = first.text.slice(0, maxChars);
          first.cut = true;
        }
        const from = taken[0]?.seq ?? Math.max(1, before);
        return { stream, entries, from, more: Math.max(0, from - 1) };
      }),

    list: (reader) =>
      store.transaction(async (tx) => {
        const items: InboxItem[] = [];
        for (const id of await tx.streamsOf(reader)) {
          const it = await item(tx, reader, id);
          if (it) items.push(it);
        }
        return items.sort((a, b) => {
          if (a.waiting > 0 !== b.waiting > 0) return a.waiting > 0 ? -1 : 1;
          if (a.waiting > 0 && a.waitingSince !== b.waitingSince)
            return (a.waitingSince ?? "") < (b.waitingSince ?? "") ? -1 : 1;
          return (b.newestAt ?? "").localeCompare(a.newestAt ?? "");
        });
      }),

    async read(reader, stream, opts = {}) {
      const { page, events } = await store.transaction((tx) =>
        readPage(tx, reader, stream, opts),
      );
      emit(events);
      return page;
    },

    cursor: (reader, stream) =>
      store.transaction(
        async (tx) => (await tx.cursor(reader, stream)) ?? zero(reader, stream),
      ),

    seen: (reader, stream, upTo) =>
      bump(reader, stream, (c, seq) => {
        const to = Math.min(upTo, seq);
        return to > c.seen ? { ...c, seen: to, told: Math.max(c.told, to) } : c;
      }),

    unseen: (reader, stream, from) =>
      bump(reader, stream, (c) => {
        const to = Math.max(c.done, from - 1);
        return to < c.seen ? { ...c, seen: to, told: Math.min(c.told, to) } : c;
      }),

    tell: (reader, stream, upTo) =>
      bump(reader, stream, (c, seq) => ({
        ...c,
        told: Math.max(c.told, Math.min(upTo, seq)),
      })),

    async done(reader, stream, opts = {}) {
      const { through, answer } = opts;
      const reason =
        opts.reason ?? (answer === undefined ? undefined : "answered");
      if (answer !== undefined && reason !== "answered")
        throw new InboxError("invalid", `an answer goes with \`answered\``);
      const events = await store.transaction(async (tx) => {
        const st = await member(tx, stream, reader);
        if (through !== undefined && (through < 1 || through > st.seq))
          throw new InboxError(
            "invalid",
            `through ${through} is not in ${stream}`,
          );
        if (answer !== undefined && !(await readable(tx, reader, answer)))
          throw new InboxError("not_found", `no entry ${answer}`);
        const c = (await tx.cursor(reader, stream)) ?? zero(reader, stream);
        const to = through ?? st.seq;
        if (to < c.done) return [];
        const next: Cursor = {
          reader,
          stream,
          seen: Math.max(c.seen, to),
          told: Math.max(c.told, to),
          done: to,
        };
        if (reason !== undefined) next.doneReason = reason;
        if (answer !== undefined) next.doneAnswer = answer;
        await tx.saveCursor(next);
        return moved(c, next);
      });
      emit(events);
    },

    async sync(bridges, opts = {}) {
      const byId = new Map(bridges.map((c) => [c.id, c]));
      // Per chat, oldest first: an earlier entry is sent before a later one.
      const due = (
        await store.transaction((tx) =>
          tx.due(now(), opts.limit ?? inboxDefaults.sync.limit, [
            ...byId.keys(),
          ]),
        )
      ).sort((a, b) =>
        a.stream === b.stream ? a.seq - b.seq : a.stream < b.stream ? -1 : 1,
      );
      const out: SyncResult = { sent: 0, retried: 0, failed: 0 };
      const stalled = new Set<string>();
      for (const d of due) {
        const bridge = byId.get(d.bridge);
        const chatKey = JSON.stringify([d.stream, d.bridge, d.chat]);
        if (!bridge || stalled.has(chatKey)) continue;
        const r = await sendOne(d, bridge);
        if (r === "sent") out.sent++;
        else if (r === "failed") out.failed++;
        else if (r === "retried") {
          out.retried++;
          stalled.add(chatKey);
        }
      }
      if (opts.reader !== undefined) await tellRead(byId, opts.reader);
      return out;
    },

    on,

    changes: (opts = {}) =>
      store.transaction(async (tx) => {
        const after = opts.after ?? 0;
        const entries = await tx.changes(
          after,
          opts.limit ?? inboxDefaults.changes.limit,
        );
        return { entries, through: entries.at(-1)?.rev ?? after };
      }),

    head: () => store.transaction((tx) => tx.head()),

    position: (consumer) => store.transaction((tx) => tx.position(consumer)),

    kept: (opts = {}) =>
      store.transaction(async (tx) => {
        const out: Kept[] = [];
        for (const entry of await tx.kept(
          opts.after ?? 0,
          opts.limit ?? inboxDefaults.kept.limit,
        ))
          out.push({
            entry,
            deliveries: await tx.deliveries(entry.stream, entry.seq),
          });
        return out;
      }),

    wipe: (stream, seq) =>
      store.transaction(async (tx) => {
        if (!(await tx.lock(stream))) return false;
        const e = await tx.entry(stream, seq);
        if (!e) return false;
        if (e.wiped) return true;
        const all = await tx.deliveries(stream, seq);
        if (all.some((d) => d.state === "pending")) return false;
        await tx.wipe(stream, seq, {
          at: now(),
          hash: await hashOf(e.id, e.body.text),
        });
        await forgotten(tx, [e]);
        return true;
      }),

    purge: ({ wipedBefore }) =>
      store.transaction(async (tx) => {
        const gone = await tx.purge(wipedBefore);
        await forgotten(tx, gone);
        return gone.length;
      }),

    removeStream: (id) =>
      store.transaction(async (tx) => {
        const st = await tx.lock(id);
        if (!st) return;
        // A stream of this id made later starts at seq 1 again.
        for (const m of st.members)
          for (const b of st.bindings)
            await tx.removePosition(readPosition(m.id, id, b));
        await tx.removeStream(id);
      }),

    async unbind(bridge, reason) {
      const failed = await store.transaction(async (tx) => {
        for (const id of await tx.boundTo(bridge)) {
          const st = await tx.lock(id);
          if (st)
            await tx.saveStream({
              ...st,
              bindings: st.bindings.filter((b) => b.bridge !== bridge),
            });
        }
        const out: Delivery[] = [];
        for (;;) {
          const page = await tx.due(END_OF_TIME, 500, [bridge]);
          for (const d of page) {
            const next: Delivery = { ...d, state: "failed", reason };
            await tx.saveDelivery(next);
            out.push(next);
          }
          if (page.length < 500) return out;
        }
      });
      emit(failed.map((delivery) => ({ kind: "sync_failed", delivery })));
    },

    unattached: (uris, use) =>
      store.transaction(async (tx) => {
        await tx.holdLog();
        const free = new Set(uris);
        for (let after = 0; free.size > 0; ) {
          const page = await tx.kept(after, 500);
          for (const e of page)
            for (const a of e.body.attachments ?? []) free.delete(a.uri);
          const last = page.at(-1);
          if (!last || page.length < 500) break;
          after = last.rev;
        }
        return use([...free]);
      }),

    consume(name, handler, opts = {}) {
      if (name.startsWith(MARK_PLACE))
        throw new InboxError(
          "invalid",
          `${name}: names with ${MARK_PLACE} are the inbox's own`,
        );
      const maxFailures = opts.maxFailures ?? inboxDefaults.consume.maxFailures;
      let closed = false;
      let running: Promise<void> | null = null;
      let again = false;
      let failing: { rev: number; n: number } | null = null;

      async function drain() {
        let pos = await store.transaction(async (tx) => {
          const at = await tx.position(name);
          if (at !== null) return at;
          const start =
            (opts.from ?? inboxDefaults.consume.from) === "start"
              ? 0
              : await tx.head();
          await tx.savePosition(name, start);
          return start;
        });
        while (!closed) {
          const page = await store.transaction((tx) => tx.changes(pos, 100));
          if (page.length === 0) return;
          for (const entry of page) {
            if (closed) return;
            try {
              await handler(entry);
            } catch (e) {
              const n = failing?.rev === entry.rev ? failing.n + 1 : 1;
              const skip = n >= maxFailures;
              failing = skip ? null : { rev: entry.rev, n };
              opts.onError?.(e, entry, skip);
              if (!skip) return;
            }
            failing = null;
            pos = entry.rev;
            await store.transaction((tx) => tx.savePosition(name, pos));
          }
        }
      }

      /** One drain at a time; a call during one runs another after it. */
      const kick = (): Promise<void> => {
        if (running) {
          again = true;
          return running;
        }
        running = (async () => {
          try {
            do {
              again = false;
              await drain();
            } while (again && !closed);
          } finally {
            running = null;
          }
        })();
        return running;
      };

      const off = on((e) => {
        if (e.kind === "appended") void kick().catch(report);
      });
      const timer = setInterval(
        () => void kick().catch(report),
        opts.everyMs ?? inboxDefaults.consume.everyMs,
      );
      (timer as { unref?: () => void }).unref?.();
      return {
        ready: kick().catch(report),
        close() {
          closed = true;
          off();
          clearInterval(timer);
        },
      };
    },
  };
}

const WAKES = new Set<string>([
  "auto",
  "screen",
  "never",
] satisfies EntryWake[]);

function byWake(entries: readonly Entry[]): Record<EntryWake, number> {
  const out = { auto: 0, screen: 0, never: 0 };
  for (const e of entries) if (e.wake !== undefined) out[e.wake]++;
  return out;
}

function byKind(entries: readonly Entry[]): Record<AuthorKind, number> {
  const out = { person: 0, agent: 0, system: 0 };
  for (const e of entries) out[e.author.kind]++;
  return out;
}

function preview(text: string, max = 80): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
