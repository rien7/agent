/**
 * Surface: what a runtime can do with context, declared by presence in the
 * style of oar. A missing member is unknown, and unknown is treated as the
 * conservative answer (no refresh, tools fixed).
 *
 * The surface never acts. The functions here say what the host should do
 * (open with this, refresh now, recycle), and the host does it. That keeps
 * this module pure and lets one policy drive every runtime.
 *
 * Per-turn context needs no capability: every runtime takes text input, so
 * the packed turn context is joined to the user's text. The runtime's own
 * transcript then holds it verbatim, as decision 1 requires.
 *
 * Pure: no IO.
 */

import { contextDefaults } from "../defaults.ts";
import { type Block, contentHash, type StableSnapshot } from "./blocks.ts";
import {
  type ContextBudget,
  type ContextLimits,
  type ContextShares,
  DEFAULT_WINDOW,
  deriveContextBudget,
} from "./budget.ts";

export interface Surface {
  /**
   * The opening context reaches the model as a session option. Absent: the
   * runtime takes none, and stable context travels in the first message.
   */
  opening?: {
    /** "replace": instead of the runtime's own system prompt; "append": after it. */
    mode: "replace" | "append";
    /**
     * When a different opening given on resume reaches the model: at once, or
     * only after the next compaction. Absent: untested, treated as never, so
     * stable drift is fixed by recycling.
     */
    refresh?: "immediate" | "next_compaction";
  };
  /** How a running session takes a changed tool list. Absent: unknown. Default: contextDefaults.surface.toolChanges. */
  toolChanges?: "full" | "additions" | "none";
  /** The host can ask for a compaction. */
  manualCompaction?: true;
  /**
   * The runtime is known to report compactions as they end. Unknown is
   * common (oar has not measured most runtimes); a host may set it once it
   * has seen one. Without it the ledger cannot void compacted deliveries.
   */
  compactionEvents?: true;
  /** The model's window, when known before the first turn. */
  window?: number;
}

/** What the runtime has reported so far. */
export interface Observed {
  /** The window it reported (a turn's context usage). */
  window?: number | null;
  /** Tokens in context at the end of the last turn. */
  tokens?: number | null;
  /** The prompt-cache retention the runtime reported writing at, when it reports one. */
  cacheTtl?: "5m" | "1h" | null;
}

/** The window to budget with: reported, else declared, else the default. */
export function windowOf(surface: Surface, observed: Observed = {}): number {
  return observed.window ?? surface.window ?? DEFAULT_WINDOW;
}

export function budgetFor(
  surface: Surface,
  observed: Observed = {},
  shares: Partial<ContextShares> = {},
  limits: ContextLimits = {},
): ContextBudget {
  return deriveContextBudget(windowOf(surface, observed), shares, limits);
}

/** How the packed stable context gets into a new session. */
export type OpeningPlan =
  | { kind: "option"; mode: "replace" | "append"; text: string }
  /** No opening option: send this once block with the first message (and again after compaction). */
  | { kind: "first_message"; block: Block };

export function planOpening(surface: Surface, stableText: string): OpeningPlan {
  if (surface.opening)
    return { kind: "option", mode: surface.opening.mode, text: stableText };
  return {
    kind: "first_message",
    block: {
      id: "opening",
      source: "opening",
      delivery: "once",
      text: stableText,
      priority: Number.MAX_SAFE_INTEGER,
      key: `opening@${contentHash(stableText)}`,
    },
  };
}

/**
 * How stable drift is cleared on this runtime.
 * - `refresh`: resume with the current opening; it applies at once.
 * - `refresh_at_compaction`: resume with the current opening every time; it
 *   applies at the next compaction, which then resets the drift.
 * - `recycle`: only a new session clears it.
 */
export type DriftRemedy = "refresh" | "refresh_at_compaction" | "recycle";

export function driftRemedy(surface: Surface): DriftRemedy {
  switch (surface.opening?.refresh) {
    case "immediate":
      return "refresh";
    case "next_compaction":
      // Safe without declared compaction events: until a compaction is seen
      // the active opening stays, deltas keep going out, and drift past the
      // threshold still recycles.
      return "refresh_at_compaction";
    default:
      return "recycle";
  }
}

/**
 * Which opening the model holds. Supplying a new opening on resume makes it
 * `pending` until it takes effect; `active` is what stable deltas are
 * measured against.
 */
export interface OpeningState {
  active: StableSnapshot;
  pending: StableSnapshot | null;
}

export function opened(snapshot: StableSnapshot): OpeningState {
  return { active: snapshot, pending: null };
}

/** The host resumed the session, supplying `supplied` as the opening. */
export function resumed(
  surface: Surface,
  state: OpeningState,
  supplied: StableSnapshot,
): OpeningState {
  switch (surface.opening?.refresh) {
    case "immediate":
      return {
        active: same(state.active, supplied) ? state.active : supplied,
        pending: null,
      };
    case "next_compaction":
      return same(state.active, supplied)
        ? { active: state.active, pending: null }
        : { active: state.active, pending: supplied };
    default:
      return state;
  }
}

/** A compaction completed: a pending opening is now the active one. */
export function compacted(state: OpeningState): OpeningState {
  return state.pending ? { active: state.pending, pending: null } : state;
}

function same(a: StableSnapshot, b: StableSnapshot): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
}

/**
 * Tool changes for a running session: which can apply now, which wait for
 * the next session (refresh or recycle). The tool set at open is the only
 * one every runtime honours; a removal that cannot apply keeps its handler
 * serving until then.
 */
export function planTools(
  surface: Surface,
  current: readonly string[],
  wanted: readonly string[],
): {
  now: { add: string[]; remove: string[] };
  later: { add: string[]; remove: string[] };
} {
  const have = new Set(current);
  const want = new Set(wanted);
  const add = wanted.filter((n) => !have.has(n));
  const remove = current.filter((n) => !want.has(n));
  const mode = surface.toolChanges ?? contextDefaults.surface.toolChanges;
  return {
    now: {
      add: mode === "none" ? [] : add,
      remove: mode === "full" ? remove : [],
    },
    later: {
      add: mode === "none" ? add : [],
      remove: mode === "full" ? [] : remove,
    },
  };
}
