/**
 * Packing: which blocks go out, at which level, within a budget.
 *
 * Two pools, never mixed: `packStable` builds a session's opening context
 * from stable blocks; `packTurn` builds what goes with one user message from
 * turn and once blocks. Neither pool lends unused budget to the other.
 *
 * Over budget, levels are lowered instead of text being cut, lowest priority
 * first: every block that has a summary becomes its summary, then blocks
 * become counts grouped by source, then they leave the pool (a once block is
 * deferred to the next turn, anything else is dropped). Finally blocks are
 * raised back, highest priority first, while they still fit. Every lowered
 * block is reported in `omitted`, with whether the model can fetch the rest.
 *
 * A `whole` block is part of the message rather than context beside it: it is
 * never lowered nor left out, and what it takes is not the others' budget.
 *
 * `packTurn` also skips what the session's context still holds (`Held`,
 * from the ledger): a once key already delivered, a turn block whose content
 * is unchanged since its last delivery.
 *
 * Deterministic for equal inputs; sizes are measured on the rendered text.
 *
 * Pure: no IO.
 */

import { contextDefaults } from "../defaults.ts";
import {
  type Block,
  type BlockProblem,
  checkBlocks,
  contentHash,
  type DeliveredBlock,
  delivered,
  type Level,
  onceKey,
} from "./blocks.ts";
import { defaultRenderer, type Group, type Renderer } from "./render.ts";
import {
  defaultTokenRates,
  estimateTokens,
  type TokenRates,
} from "./tokens.ts";

export interface PackOptions {
  /** Tokens available: for a turn, min(turnCap, what is left of turnTotal). */
  budget: number;
  /**
   * The model can fetch a block's `ref` (a resolve tool is registered and
   * serves it); otherwise lowered blocks are lossy. A function decides per
   * block, for hosts where only some sources resolve.
   */
  resolvable: boolean | ((block: Block) => boolean);
  renderer?: Renderer;
  rates?: TokenRates;
}

/** What the session's live context still holds, from the ledger. */
export interface Held {
  once: ReadonlySet<string>;
  /** Turn block id → hash of its latest delivery still in context. */
  turn: ReadonlyMap<string, string>;
}

export interface Omission {
  id: string;
  source: string;
  delivery: Block["delivery"];
  /** The level it went out at, or why it did not go out. */
  level: "summary" | "count" | "deferred" | "dropped";
  ref?: string;
  /** The model can get the full text (resolvable, and the block has a ref). */
  retrievable: boolean;
}

export interface Packed {
  /** Exactly what to send. */
  text: string;
  tokens: number;
  /** Of these, what `whole` blocks take: outside the budget. */
  outside: number;
  /** Blocks that went out, in output order, with their level. */
  placed: { block: Block; level: Level }[];
  omitted: Omission[];
  /** Turn blocks skipped because the context still holds the same content. */
  unchanged: string[];
  /** Once blocks skipped because the context still holds them. */
  already: string[];
  /** Ledger entries for what went out (turn and once only). */
  delivered: DeliveredBlock[];
  /** Blocks left out because they are malformed (see `checkBlocks`). */
  problems: BlockProblem[];
}

type State = Level | "out";

interface Item {
  block: Block;
  index: number;
  state: State;
}

/** A session's opening: stable and opening blocks. */
export function packStable(
  blocks: readonly Block[],
  options: PackOptions,
): Packed {
  return pack(
    blocks.filter((b) => b.delivery === "stable" || b.delivery === "opening"),
    options,
    null,
  );
}

export function packTurn(
  blocks: readonly Block[],
  options: PackOptions & { held?: Held },
): Packed {
  return pack(
    blocks.filter((b) => b.delivery === "turn" || b.delivery === "once"),
    options,
    options.held ?? { once: new Set(), turn: new Map() },
  );
}

function pack(
  input: readonly Block[],
  options: PackOptions,
  held: Held | null,
): Packed {
  const renderer = options.renderer ?? defaultRenderer;
  const canFetch =
    typeof options.resolvable === "function"
      ? options.resolvable
      : () => options.resolvable as boolean;
  const rates = options.rates ?? defaultTokenRates;
  const problems = checkBlocks(input, rates);
  const malformed = new Set(
    problems.filter((p) => p.kind !== "duplicate_id").map((p) => p.id),
  );
  const seen = new Set<string>();
  const unchanged: string[] = [];
  const already: string[] = [];
  const items: Item[] = [];
  for (const block of input) {
    // A duplicate id keeps its first block; a malformed block is left out.
    if (seen.has(block.id)) continue;
    seen.add(block.id);
    if (malformed.has(block.id)) continue;
    if (held && block.delivery === "once" && held.once.has(onceKey(block))) {
      already.push(block.id);
      continue;
    }
    if (
      held &&
      block.delivery === "turn" &&
      held.turn.get(block.id) === contentHash(block.text)
    ) {
      unchanged.push(block.id);
      continue;
    }
    items.push({ block, index: items.length, state: "full" });
  }

  // Output order: priority (high first), then source order.
  const order = [...items].sort(
    (a, b) =>
      (b.block.priority ?? contextDefaults.block.priority) -
        (a.block.priority ?? contextDefaults.block.priority) ||
      a.index - b.index,
  );
  const render = () => {
    const parts: string[] = [];
    const groups = new Map<string, Group>();
    const groupAt = new Map<string, number>();
    for (const it of order) {
      if (it.state === "out") continue;
      if (it.state === "count") {
        const g = groups.get(it.block.source);
        if (g) {
          g.ids.push(it.block.id);
          if (it.block.ref) g.refs.push(it.block.ref);
        } else {
          groups.set(it.block.source, {
            source: it.block.source,
            delivery: it.block.delivery,
            ids: [it.block.id],
            refs: it.block.ref ? [it.block.ref] : [],
          });
          groupAt.set(it.block.source, parts.length);
          parts.push("");
        }
        continue;
      }
      parts.push(
        it.state === "full"
          ? renderer.full(it.block)
          : renderer.summary(it.block),
      );
    }
    for (const [source, g] of groups)
      parts[groupAt.get(source) as number] = renderer.group(g);
    return parts.join(renderer.separator);
  };
  const size = () => estimateTokens(render(), rates);
  const outside = estimateTokens(
    order
      .filter((it) => it.block.whole)
      .map((it) => renderer.full(it.block))
      .join(renderer.separator),
    rates,
  );
  const fits = () => size() - outside <= options.budget;

  const lowest = order.filter((it) => !it.block.whole).reverse();
  for (const target of ["summary", "count", "out"] as const) {
    for (const it of lowest) {
      if (fits()) break;
      if (rank(it.state) >= rank(target)) continue;
      if (target === "summary" && it.block.summary === undefined) continue;
      const before = size();
      const was = it.state;
      it.state = target;
      // A lower level that does not shrink the text is no help.
      if (target !== "out" && size() >= before) it.state = was;
    }
    if (fits()) break;
  }
  // Raise back, highest priority first, while it still fits.
  for (const it of order) {
    for (const up of ["full", "summary", "count"] as const) {
      if (rank(up) >= rank(it.state)) break;
      if (up === "summary" && it.block.summary === undefined) continue;
      const was = it.state;
      it.state = up;
      if (fits()) break;
      it.state = was;
    }
  }

  const text = render();
  const placed = order
    .filter((it) => it.state !== "out")
    .map((it) => ({ block: it.block, level: it.state as Level }));
  const omitted: Omission[] = [];
  for (const it of order) {
    if (it.state === "full") continue;
    const o: Omission = {
      id: it.block.id,
      source: it.block.source,
      delivery: it.block.delivery,
      level:
        it.state === "out"
          ? it.block.delivery === "once"
            ? "deferred"
            : "dropped"
          : it.state,
      retrievable: it.block.ref !== undefined && canFetch(it.block),
    };
    if (it.block.ref !== undefined) o.ref = it.block.ref;
    omitted.push(o);
  }
  return {
    text,
    tokens: estimateTokens(text, rates),
    outside,
    placed,
    omitted,
    unchanged,
    already,
    delivered: placed
      .filter((p) => p.block.delivery === "turn" || p.block.delivery === "once")
      .map((p) => {
        const d = delivered(p.block, p.level);
        if (
          p.level !== "full" &&
          p.block.ref !== undefined &&
          canFetch(p.block)
        )
          d.retrievable = true;
        return d;
      }),
    problems,
  };
}

const rank = (s: State) => ({ full: 0, summary: 1, count: 2, out: 3 })[s];
