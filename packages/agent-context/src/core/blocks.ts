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
 * - `turn`: recomputed every turn and sent with that turn's user message.
 *   What was sent is recorded with the message (`TurnRecord`) and replayed
 *   verbatim, never recomputed, so replays and forks see what the model saw.
 * - `once`: sent at most once per session per `onceKey` (a notice, a stable
 *   delta). The ledger remembers which keys a session has had.
 *
 * Pure: no IO.
 */

import {
  defaultTokenRates,
  estimateTokens,
  type TokenRates,
} from "./tokens.ts";

export type Delivery = "stable" | "turn" | "once";

export interface Block {
  /** Unique within one collection and stable across turns: "memory.entry". */
  id: string;
  /** The producer, for the ledger and diagnostics. */
  source: string;
  delivery: Delivery;
  text: string;
  /** Kept first when over budget; default 0. */
  priority?: number;
  /** "lines": may be cut to a prefix of whole lines; "whole" (default): kept or dropped. */
  shrink?: "lines" | "whole";
  /** References the text mentions (`domain:noun/id`), for resolution and backlinks. */
  refs?: readonly string[];
  /** `once` only: identifies the occurrence. Default: id plus content hash. */
  key?: string;
}

/** What a turn or once block looked like when it was sent; stored with the message. */
export interface DeliveredBlock {
  id: string;
  source: string;
  delivery: "turn" | "once";
  text: string;
  hash: string;
  key?: string;
}

/** The context delivered with one user message; replayed verbatim. */
export interface TurnRecord {
  turn: string;
  at: string;
  blocks: DeliveredBlock[];
}

const ID = /^[a-z0-9][a-z0-9_-]*(\.[a-z0-9][a-z0-9_-]*)*$/;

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
  | { kind: "key_without_once"; id: string };

/** Problems in a collection; an empty list means it can be packed. */
export function checkBlocks(blocks: readonly Block[]): BlockProblem[] {
  const problems: BlockProblem[] = [];
  const seen = new Set<string>();
  for (const b of blocks) {
    if (!ID.test(b.id)) problems.push({ kind: "invalid_id", id: b.id });
    else if (seen.has(b.id)) problems.push({ kind: "duplicate_id", id: b.id });
    seen.add(b.id);
    if (b.key !== undefined && b.delivery !== "once")
      problems.push({ kind: "key_without_once", id: b.id });
  }
  return problems;
}

export function onceKey(block: Block): string {
  return block.key ?? `${block.id}@${contentHash(block.text)}`;
}

export function delivered(block: Block): DeliveredBlock {
  if (block.delivery === "stable")
    throw new Error(`stable block ${block.id} is not delivered per turn`);
  const out: DeliveredBlock = {
    id: block.id,
    source: block.source,
    delivery: block.delivery,
    text: block.text,
    hash: contentHash(block.text),
  };
  if (block.delivery === "once") out.key = onceKey(block);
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

function lineDiff(a: string, b: string) {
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
