/**
 * The record: streams (where things are said or happen) and their entries
 * (append-only, numbered per stream by `seq` and across the inbox by `rev`).
 * Readers' positions (`Cursor`, a consumer's `rev`) and the record's ties to
 * outside chats (`ExternalRef`, `Delivery`) are the only state that
 * changes.
 *
 * Pure: no IO.
 */

export type AuthorKind = "person" | "agent" | "system";

export interface Member {
  id: string;
  kind: AuthorKind;
  name?: string;
}

/** Where a stream meets an outside place: one chat (and thread) of a bridge. */
export interface Binding {
  bridge: string;
  chat: string;
  thread?: string;
}

/**
 * Where things are said or happen: a direct chat, a group, a thread, or one
 * object (a job, a rule, a reminder). `kind` is the product's word.
 *
 * `settle`: when the stream leaves a reader's inbox. `read`: once nothing
 * is unread. `done`: only once marked done; new activity brings it back.
 * Default: inboxDefaults.stream.settle.
 */
export interface Stream {
  id: string;
  kind: string;
  title?: string;
  /** The stream this one hangs off (a thread's group, a job's conversation). */
  parent?: string;
  members: Member[];
  bindings: Binding[];
  settle?: "read" | "done";
}

/** A stream with its position: the last seq and when it was written. */
export interface StreamState extends Stream {
  seq: number;
  lastAt: string | null;
}

export interface Attachment {
  name: string;
  /** Where the bytes are (a URL, a path, a blob key: the host's). */
  uri: string;
  mediaType?: string;
  size?: number;
}

export interface EntryBody {
  text: string;
  attachments?: Attachment[];
  /** References the text points at (`domain:noun/id`). */
  refs?: string[];
  /** Structured payload of an event, for the host. */
  data?: Record<string, unknown>;
}

/**
 * - `message`: said by someone.
 * - `event`: something happened (a job's progress, a rule fired).
 * - `edit`: a new text for `target`.
 * - `retract`: `target` was taken back.
 */
export type EntryKind = "message" | "event" | "edit" | "retract";

/**
 * How an entry that waits on its reader wakes it, when it says (`Entry.wake`):
 * as something that happened and is to be handled now (`auto`), as something
 * a screen decides on (`screen`), or not at all: it is there when the reader
 * next looks (`never`). Without it, an entry wakes by who wrote it. These are
 * the run's wake classes of the same names (`@rien7/agent/run`).
 */
export type EntryWake = "auto" | "screen" | "never";

export interface Entry {
  stream: string;
  seq: number;
  /**
   * The entry's place in the whole inbox, in commit order: an entry with a
   * higher rev became visible after every entry with a lower one.
   */
  rev: number;
  /** Unique across the inbox. */
  id: string;
  author: Member;
  at: string;
  kind: EntryKind;
  body: EntryBody;
  /** The bridge it came in through; absent: written in the record. */
  via?: string;
  /** Member ids the entry names. */
  mentions?: string[];
  /** The seq it answers, in the same stream. */
  replyTo?: number;
  /** `edit` / `retract`: the seq it changes. */
  target?: number;
  /** The writer's idempotency key (unique per stream). */
  key?: string;
  /** How it wakes its reader, when not by who wrote it. */
  wake?: EntryWake;
  /** What it said is gone (`Inbox.wipe`): `body` is empty, everything else is as it was. */
  wiped?: Wiped;
}

/** What is left of a wiped entry's content. */
export interface Wiped {
  at: string;
  /**
   * Of the entry's id and text (SHA-256), so that what is sent again is known
   * to be the same. It hides nothing that can be guessed: a short text can be
   * found by trying.
   */
  hash: string;
}

/**
 * A reader's positions in one stream: `seen` (content given to it, up to),
 * `told` (told that there is more, up to), `done` (where it marked the
 * stream done).
 */
export interface Cursor {
  reader: string;
  stream: string;
  seen: number;
  told: number;
  done: number;
  /** Why it was marked done there, when that was said. */
  doneReason?: DoneReason;
  /** The entry that answered what was waiting (`inbox:entry/<id>`), in any stream. */
  doneAnswer?: string;
}

/** `no_reply`: nothing to say; `answered`: it was answered, here or elsewhere. */
export type DoneReason = "no_reply" | "answered";

/** Entries `from` … `to` (seqs, both included) of one stream: what a reader was given to read at once. */
export interface ReadSpan {
  stream: string;
  from: number;
  to: number;
}

/** An entry's id in an outside chat; unique per (bridge, chat). */
export interface ExternalRef {
  bridge: string;
  chat: string;
  externalId: string;
  stream: string;
  seq: number;
}

export type DeliveryState = "pending" | "done" | "failed";

/** Sending one entry to one binding: its progress, part by part. */
export interface Delivery {
  stream: string;
  seq: number;
  bridge: string;
  chat: string;
  thread?: string;
  state: DeliveryState;
  /** The bridge's ids of the parts sent so far (an edit: of the target's). */
  externalIds: string[];
  attempts: number;
  nextAt: string;
  reason?: string;
}

export const ref = {
  stream: (id: string) => `inbox:stream/${id}`,
  entry: (id: string) => `inbox:entry/${id}`,
};
