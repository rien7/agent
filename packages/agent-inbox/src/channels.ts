/**
 * The channel contract: an outside place where a stream's chat lives
 * (a messenger, a group chat, an app's own conversation view).
 *
 * Inbound, an adapter calls `inbox.ingest` with each message it receives;
 * outbound, `inbox.sync` calls the channel for entries the record has and
 * the chat has not yet. Capabilities are members that may be absent (as in
 * oar): a channel without `edit` cannot edit, and an edit to it fails
 * `unsupported` instead of being faked.
 *
 * Notifications to people (push, alerts) are not channels: a channel keeps a
 * conversation faithfully, a notifier interrupts as little as it can.
 */

import type { Attachment } from "./types.ts";

export interface ChannelTarget {
  chat: string;
  thread?: string;
}

/** A quick reply offered with a message: pressing it sends `label` as a reply. */
export interface OutAction {
  id: string;
  label: string;
}

/** One message as the channel sends it: a stream entry may be several. */
export interface OutPart {
  text: string;
  /** On the first part only. */
  attachments?: Attachment[];
  /**
   * On the first part only: buttons where the channel has them, else
   * ignored (the text reads without them). On an edit, `[]` takes them away.
   */
  actions?: OutAction[];
  /** The channel's id of the message this one answers. */
  replyTo?: string;
}

export interface Channel {
  readonly id: string;
  readonly limits: { readonly maxChars: number };
  /**
   * Send one part; returns the channel's id for it. `key` is stable across
   * retries of the same part: pass it on where the channel deduplicates.
   */
  send(
    target: ChannelTarget,
    part: OutPart,
    options: { key: string },
  ): Promise<{ externalId: string }>;
  /** Replace the text of messages sent earlier (their ids, in order). */
  edit?(
    target: ChannelTarget,
    externalIds: readonly string[],
    parts: readonly OutPart[],
  ): Promise<void>;
  /** Take messages back. */
  retract?(
    target: ChannelTarget,
    externalIds: readonly string[],
  ): Promise<void>;
  /** Show that a reply is being written. */
  typing?(target: ChannelTarget): Promise<void>;
}

/**
 * A send that failed. `retryable`: the same part may succeed later (rate
 * limit, timeout, outage); otherwise the delivery fails for good (the chat
 * is gone, the bot was removed). Other errors count as retryable.
 */
export class ChannelError extends Error {
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  constructor(
    message: string,
    options: { retryable: boolean; retryAfterMs?: number },
  ) {
    super(message);
    this.name = "ChannelError";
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
