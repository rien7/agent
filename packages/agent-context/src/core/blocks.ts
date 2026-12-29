/**
 * Blocks: the unit of context. A source (the memory, a calendar, a task
 * list…) turns facts into blocks; packing, delivery and the ledger only ever
 * see blocks. A block carries content and how it is delivered, never wording
 * about it: headings such as "this is your memory" are the host's.
 *
 * Delivery:
 * - `stable`: part of the session's opening context (system prompt or its
 *   equivalent). Changing it mid-session is costly, so a change is not
 *   re-sent as a whole: `stableDelta` says what changed, the host delivers
 *   that as a `once` block, and a lifecycle policy recycles the session when
 *   accumulated drift is large.
 * - `turn`: recomputed every turn and sent with that turn's user message,
 *   unless the same content is still in the session's context. What was sent
 *   is recorded with the message (`TurnRecord`) and replayed verbatim, never
 *   recomputed, so replays and forks see what the model saw.
 * - `once`: sent at most once per session per `onceKey` (a notice, a stable
 *   delta). The ledger remembers which keys a session has had.
 * - `opening`: part of a new session's opening only, like `stable`, but
 *   never re-sent and never measured for drift: what a session starts from
 *   (recent messages, the work in progress), which the session itself then
 *   moves past.
 *
 * A block may say how far it can be trusted (`Standing`): `live` state read
 * as the session opens, the agent's `own` earlier notes, or a `record` of
 * what happened. Renderers show it as a neutral attribute, so the model can
 * weigh an old note of its own against the live state without being told.
 *
 * Every block has up to three levels (`Level`): its full text, a one-line
 * summary, or a count shared with the other blocks of its source. Packing
 * lowers levels instead of cutting text, so the model never sees half a
 * list it might take for the whole; with a `ref` the rest is one tool call
 * away.
 *
 * Pure: no IO.
 */

import {
  defaultTokenRates,
  estimateTokens,
  type TokenRates,
} from "./tokens.ts";

export type Delivery = "stable" | "turn" | "once" | "opening";

/**
 * - `live`: current state, read when the block was made (the host's own objects).
 * - `own`: what the agent itself wrote earlier (its todo list, its last notes); may be out of date.
 * - `record`: what happened (messages, actions), as recorded.
 */
export type Standing = "live" | "own" | "record";

/**
 * How much of a block was delivered. `summary` and `count` are lossless for
 * the model only when the full text is retrievable by `ref`.
 */
export type Level = "full" | "summary" | "count";

export interface Block {
  /** Unique within one collection and stable across turns: "memory.entry". */
  id: string;
  /** The producer, for the ledger and diagnostics; count-level blocks are grouped by it. */
  source: string;
  delivery: Delivery;
  text: string;
  /** Kept at full level first when over budget. Default: contextDefaults.block.priority. */
  priority?: number;
  /**
   * Part of what was asked, not context beside it (something a person
   * attached to the message): always sent in full, and not counted against
   * the budget, as the message itself is not.
   */
  whole?: true;
  /**
   * `opening` only: the message whose turn goes on in the session it opens
   * (`ContextScope.opening.resend`), when this block lists everything that
   * turn did so far. Without one that goes out in full, the turn does not go on.
   */
  turn?: string;
  /** One line saying what the full text is, for when it does not fit. Bounded (`checkBlocks`). */
  summary?: string;
  /** Where the full text can be fetched (`domain:noun/id`), so summaries and counts lose nothing. */
  ref?: string;
  /** References the text mentions, for resolution and backlinks. */
  refs?: readonly string[];
  /** `once` only: identifies the occurrence. Default: id plus content hash. */
  key?: string;
  /** How far the content can be trusted; rendered as an attribute. */
  standing?: Standing;
  /** Neutral facts about the content (`at`, `state`…), rendered as attributes. Keys: lowercase words. */
  attrs?: Readonly<Record<string, string>>;
}

/** What the ledger keeps about one delivered turn or once block. */
export interface DeliveredBlock {
  id: string;
  source: string;
  delivery: "turn" | "once";
  level: Level;
  /** Hash of the full text, whatever the level. */
  hash: string;
  key?: string;
  ref?: string;
  /** Lowered, but the model can fetch the rest (set by packing). */
  retrievable?: true;
}

/**
 * The context attached to one user message. `text` is exactly what was sent
 * and is replayed verbatim; the first record of a message wins on retry.
 */
/** An image file sent with a message: a path on the machine the runtime runs on. */
export interface ImageInput {
  path: string;
  mediaType?: string;
}

export interface TurnRecord {
  messageId: string;
  at: string;
  text: string;
  /** Images sent with it (paths, never bytes). */
  images?: ImageInput[];
  blocks: DeliveredBlock[];
}

const ID = /^[a-z0-9][a-z0-9_-]*(\.[a-z0-9][a-z0-9_-]*)*$/;
const ATTR = /^[a-z][a-z0-9_-]*$/;
/** Attribute names the default renderer writes itself. */
const RESERVED = new Set([
  "id",
  "source",
  "ref",
  "refs",
  "level",
  "count",
  "standing",
]);

/** 64-bit FNV-1a variant as 16 hex characters: change detection, not security. */
export function contentHash(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0xcbf29ce4;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x01000193) >>> 0;
    h2 = (h2 ^ (h1 >>> 7)) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

export type BlockProblem =
  | { kind: "invalid_id"; id: string }
  | { kind: "duplicate_id"; id: string }
  | { kind: "key_without_once"; id: string }
  | { kind: "invalid_attr"; id: string; attr: string }
  | { kind: "summary_too_long"; id: string; tokens: number }
  | { kind: "multiline_summary"; id: string };

/** Summaries are one line of at most this many estimated tokens. */
export const SUMMARY_MAX_TOKENS = 80;

/** Problems in a collection; an empty list means it can be packed. */
export function checkBlocks(
  blocks: readonly Block[],
  rates: TokenRates = defaultTokenRates,
): BlockProblem[] {
  const problems: BlockProblem[] = [];
  const seen = new Set<string>();
  for (const b of blocks) {
    if (!ID.test(b.id)) problems.push({ kind: "invalid_id", id: b.id });
    else if (seen.has(b.id)) problems.push({ kind: "duplicate_id", id: b.id });
    seen.add(b.id);
    if (b.key !== undefined && b.delivery !== "once")
      problems.push({ kind: "key_without_once", id: b.id });
    for (const a of Object.keys(b.attrs ?? {}))
      if (!ATTR.test(a) || RESERVED.has(a))
        problems.push({ kind: "invalid_attr", id: b.id, attr: a });
    if (b.summary !== undefined) {
      if (b.summary.includes("\n"))
        problems.push({ kind: "multiline_summary", id: b.id });
      const tokens = estimateTokens(b.summary, rates);
      if (tokens > SUMMARY_MAX_TOKENS)
        problems.push({ kind: "summary_too_long", id: b.id, tokens });
    }
  }
  return problems;
}

export function onceKey(block: Block): string {
  return block.key ?? `${block.id}@${contentHash(block.text)}`;
}

export function delivered(block: Block, level: Level): DeliveredBlock {
  if (block.delivery === "stable" || block.delivery === "opening")
    throw new Error(
      `${block.delivery} block ${block.id} is not delivered per turn`,
    );
  const out: DeliveredBlock = {
    id: block.id,
    source: block.source,
    delivery: block.delivery,
    level,
    hash: contentHash(block.text),
  };
  if (block.delivery === "once") out.key = onceKey(block);
  if (block.ref !== undefined) out.ref = block.ref;
  return out;
}

/** The stable context a session opened with: id → text. */
export type StableSnapshot = ReadonlyMap<string, string>;

export function stableSnapshot(blocks: readonly Block[]): StableSnapshot {
  return new Map(
    blocks.filter((b) => b.delivery === "stable").map((b) => [b.id, b.text]),
  );
}

export interface StableChange {
  id: string;
  kind: "added" | "removed" | "changed";
  /** Lines in the new text and not the old (counting duplicates), in new order. */
  added: string[];
  /** Lines in the old text and not the new, in old order. */
  removed: string[];
}

export interface StableDelta {
  changes: StableChange[];
  /** Estimated tokens of all added and removed lines: what the model has not seen. */
  driftTokens: number;
}

/**
 * What changed between the stable context a session opened with and the
 * current one. Line-level and order-insensitive: moving a line is not a
 * change, blank lines and trailing spaces are ignored.
 */
export function stableDelta(
  before: StableSnapshot,
  after: StableSnapshot,
  rates: TokenRates = defaultTokenRates,
): StableDelta {
  const changes: StableChange[] = [];
  const ids = [...new Set([...before.keys(), ...after.keys()])];
  let drift = 0;
  for (const id of ids) {
    const a = before.get(id);
    const b = after.get(id);
    if (a === b) continue;
    const { added, removed } = lineDiff(a ?? "", b ?? "");
    if (
      a !== undefined &&
      b !== undefined &&
      added.length + removed.length === 0
    )
      continue;
    changes.push({
      id,
      kind: a === undefined ? "added" : b === undefined ? "removed" : "changed",
      added,
      removed,
    });
    for (const l of [...added, ...removed]) drift += estimateTokens(l, rates);
  }
  return { changes, driftTokens: drift };
}

const meaningful = (text: string) =>
  text
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() !== "");

/** The lines of one text and not the other, order aside; blank lines and trailing spaces do not count. */
export function lineDiff(a: string, b: string) {
  const left = new Map<string, number>();
  for (const l of meaningful(a)) left.set(l, (left.get(l) ?? 0) + 1);
  const added: string[] = [];
  for (const l of meaningful(b)) {
    const n = left.get(l) ?? 0;
    if (n > 0) left.set(l, n - 1);
    else added.push(l);
  }
  const removed: string[] = [];
  for (const l of meaningful(a)) {
    const n = left.get(l) ?? 0;
    if (n > 0) {
      removed.push(l);
      left.set(l, n - 1);
    }
  }
  return { added, removed };
}
