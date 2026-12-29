/**
 * The bridge contract: between the record and one outside place where a
 * stream's chat lives (a messenger, a group chat, an app's own conversation
 * view, another agent's interface).
 *
 * Inbound, `connect` runs the bridge's receiving side and hands what
 * arrives to its port (`inbox.port`); outbound, `inbox.sync` calls the
 * bridge for entries the record has and the chat has not yet. The record
 * is the only copy of the conversation: a bridge keeps at most its own
 * place in the outside platform (`BridgePort.kv`).
 *
 * Capabilities are members that may be absent: a bridge without `edit`
 * cannot edit, and an edit to it fails `unsupported` instead of being
 * faked; without `connect` nothing comes in; without `open` conversations
 * are only the chats that already exist.
 *
 * Another agent behind a bridge is spoken to like a contact, not called
 * like a function: `send` is accepted at once, and what it answers, if
 * anything, comes in later through the port.
 *
 * `runBridges` keeps bridges connected for anything that has an inbox.
 *
 * Notifications to people (push, alerts) are not bridges: a bridge keeps a
 * conversation faithfully, a notifier interrupts as little as it can.
 */

import type { IngestInput, IngestResult } from "./inbox.ts";
import type { Attachment } from "./types.ts";

export * from "./running.ts";

export interface BridgeTarget {
  chat: string;
  thread?: string;
}

/** A quick reply offered with a message: pressing it sends `label` as a reply. */
export interface OutAction {
  id: string;
  label: string;
}

/** One message as the bridge sends it: a stream entry may be several. */
export interface OutPart {
  text: string;
  /** On the first part only. */
  attachments?: Attachment[];
  /**
   * On the first part only: buttons where the bridge has them, else
   * ignored (the text reads without them). On an edit, `[]` takes them away.
   */
  actions?: OutAction[];
  /** The bridge's id of the message this one answers. */
  replyTo?: string;
}

/** Whether the other side is working on a reply, idle, or gone. */
export type BridgeState = "working" | "idle" | "gone";

/**
 * How a bridge's inbound side stands with its outside platform.
 * - `connecting`: being tried, and nothing answered yet.
 * - `connected`: the platform answered, and what comes is heard.
 * - `down`: it cannot be reached, or refused; it is tried again.
 * - `idle`: there is nothing to connect with (no account).
 */
export type LinkState = "connecting" | "connected" | "down" | "idle";

/** A bridge's own small storage: its place in the outside platform (an offset, a cursor). `undefined` deletes. */
export interface BridgeKv {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}

/** What `connect` hands what arrives to: the inbox, for this bridge (`inbox.port`). */
export interface BridgePort {
  /** `inbox.ingest` with this bridge's id filled in: each outside message is taken once, so reading back too far adds nothing. */
  ingest(input: Omit<IngestInput, "bridge">): Promise<IngestResult>;
  /**
   * The other side (`by`, named as the bridge names authors) read up to
   * this message: its `seen` moves there. A part of a longer entry counts for the entry;
   * someone who is not a member moves nothing.
   */
  read(target: BridgeTarget, externalId: string, by: string): Promise<void>;
  /** The other side is working on a reply, idle, or gone. Live only: never recorded. */
  status(target: BridgeTarget, state: BridgeState): void;
  /**
   * How the connection stands, as only the bridge knows it: `connected` once
   * the platform answered, `idle` while it has no account, `connecting` when
   * it begins with another one, `down` while it waits by itself (`retryAt`,
   * epoch milliseconds). Said again it changes nothing. A bridge that never
   * says is `connected` from the first thing it brings in. Absent: whoever
   * runs the bridge does not keep track.
   */
  link?(state: LinkState, retryAt?: number): void;
  kv: BridgeKv;
  /**
   * Where what lets someone write or sign in is kept (a token), by the host's
   * own means. Absent: the host gave none. A bridge then has such a thing in
   * memory only, and never puts it in `kv`.
   */
  secrets?: BridgeKv;
}

export interface Bridge {
  readonly id: string;
  /** `attachments: false`: the outside place takes none; `OutPart.attachments` is ignored. */
  readonly limits: {
    readonly maxChars: number;
    readonly attachments?: boolean;
  };
  /**
   * Send one part; returns the bridge's id for it. `key` is stable across
   * retries of the same part: pass it on where the bridge deduplicates.
   */
  send(
    target: BridgeTarget,
    part: OutPart,
    options: { key: string },
  ): Promise<{ externalId: string }>;
  /** Replace the text of messages sent earlier (their ids, in order). */
  edit?(
    target: BridgeTarget,
    externalIds: readonly string[],
    parts: readonly OutPart[],
  ): Promise<void>;
  /** Take messages back. */
  retract?(target: BridgeTarget, externalIds: readonly string[]): Promise<void>;
  /**
   * What the other side wrote was read here, up to this message (its id).
   * Called again it changes nothing.
   */
  read?(target: BridgeTarget, externalId: string): Promise<void>;
  /** Show that a reply is being written. It goes away by itself: whoever says it says it again while it holds. */
  typing?(target: BridgeTarget): Promise<void>;
  /** How long one `typing` shows (ms); absent: the bridge does not say. */
  readonly typingMs?: number;
  /** Start a new conversation with someone on the other side (a new session of a wrapped agent). */
  open?(peer: string, options?: { title?: string }): Promise<BridgeTarget>;
  /**
   * Run the inbound side (messages, read receipts, status) until `signal`
   * aborts, then resolve. What came while it was not connected is caught
   * up from the bridge's own place (`port.kv`). Rejects when it cannot go
   * on; whoever runs it may connect again.
   */
  connect?(port: BridgePort, signal: AbortSignal): Promise<void>;
}

/**
 * A send that failed. `retryable`: the same part may succeed later (rate
 * limit, timeout, outage); otherwise the delivery fails for good (the chat
 * is gone, the bot was removed). Other errors count as retryable.
 */
export class BridgeError extends Error {
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  constructor(
    message: string,
    options: { retryable: boolean; retryAfterMs?: number },
  ) {
    super(message);
    this.name = "BridgeError";
    this.retryable = options.retryable;
    if (options.retryAfterMs !== undefined)
      this.retryAfterMs = options.retryAfterMs;
  }
}

/**
 * Split text into parts of at most `max` characters, at the last paragraph
 * break, else line break, else sentence end, else space inside the limit;
 * a run with none of them is cut hard.
 */
export function splitText(text: string, max: number): string[] {
  if (max < 1) throw new Error("max must be positive");
  const parts: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const window = rest.slice(0, max);
    const at =
      cutAt(window, /\n\s*\n/g) ??
      cutAt(window, /\n/g) ??
      cutAt(window, /[。！？!?.](?=\s|$)|[。！？]/g) ??
      cutAt(window, /\s/g) ??
      max;
    parts.push(rest.slice(0, at).trimEnd());
    rest = rest.slice(at).replace(/^\s+/, "");
  }
  if (rest.length > 0 || parts.length === 0) parts.push(rest);
  return parts;
}

/** The end of the last match past half the window (so parts are not tiny). */
function cutAt(window: string, re: RegExp): number | null {
  let best: number | null = null;
  for (const m of window.matchAll(re)) {
    const end = (m.index ?? 0) + m[0].length;
    if (end >= window.length / 2 && end <= window.length) best = end;
  }
  return best;
}
