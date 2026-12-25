/**
 * Ledger: what one session's context still holds.
 *
 * It answers `held()` for packing (skip what is still there) and tracks the
 * opening the model holds, the turn context used in this epoch, and the
 * compactions so far. An epoch ends with every completed compaction: the
 * runtime does not say which messages survive one, so everything delivered
 * before it is void and goes out again when needed. Re-sending what may
 * still be there costs tokens; believing something is there when it is not
 * would leave the model without it.
 *
 * Every function returns a new ledger; `ledgerToJson` / `ledgerFromJson`
 * persist it through any state store.
 *
 * Pure: no IO.
 */

import {
  type Block,
  contentHash,
  type DeliveredBlock,
  type Level,
  type StableDelta,
  type StableSnapshot,
} from "./blocks.ts";
import type { Held } from "./pack.ts";
import {
  compacted,
  type OpeningState,
  opened,
  resumed,
  type Surface,
} from "./surface.ts";
import {
  defaultTokenRates,
  estimateTokens,
  type TokenRates,
} from "./tokens.ts";

export interface LedgerEntry {
  id: string;
  delivery: "turn" | "once";
  key?: string;
  hash: string;
  level: Level;
  /** The model has the full text, or can fetch it. */
  retrievable: boolean;
  epoch: number;
  messageId: string;
}

export type RecycleReason =
  | "drift"
  | "drift_overflow"
  | "turn_total"
  | "compactions"
  | "cold"
  /** The host restarted and cannot resume the session. */
  | "restart"
  /** The host changed what the session runs on (model, runtime). */
  | "switch";

export interface Ledger {
  session: string;
  epoch: number;
  opening: OpeningState;
  /** This epoch's deliveries: every once key, the latest delivery of each turn block. */
  entries: LedgerEntry[];
  /** Recent message ids with a record, so a retry keeps the first one. */
  messages: string[];
  /** Turn and once tokens sent this epoch, and completed compactions this session. */
  used: { tokens: number; compactions: number };
  turns: number;
  lastTurnAt: string | null;
  /** A recycle that is due at the next idle point. */
  recycle: { reason: RecycleReason; since: string } | null;
  /** The epoch in which a compaction was last asked for: asked once per epoch. */
  compactAsked: number | null;
  /** When the last recycle could not complete (a source failed, the open failed). */
  recycleFailed: string | null;
}

const RECENT_MESSAGES = 256;

export function openLedger(session: string, stable: StableSnapshot): Ledger {
  return {
    session,
    epoch: 0,
    opening: opened(stable),
    entries: [],
    messages: [],
    used: { tokens: 0, compactions: 0 },
    turns: 0,
    lastTurnAt: null,
    recycle: null,
    compactAsked: null,
    recycleFailed: null,
  };
}

/** What packing may skip: this epoch's deliveries the model has in full or can fetch. */
export function held(ledger: Ledger): Held {
  const once = new Set<string>();
  const turn = new Map<string, string>();
  for (const e of ledger.entries) {
    if (e.epoch !== ledger.epoch || !e.retrievable) continue;
    if (e.delivery === "once" && e.key !== undefined) once.add(e.key);
    else if (e.delivery === "turn") turn.set(e.id, e.hash);
  }
  return { once, turn };
}

export interface TurnInput {
  messageId: string;
  at: string;
  /** `Packed.delivered`. */
  delivered: readonly DeliveredBlock[];
  /** `Packed.tokens`. */
  tokens: number;
  /** Whether the model could fetch refs this turn; packing also marks each delivered block it knows to be retrievable. */
  resolvable: boolean;
  /** False when this turn's stable delta did not fit whole: recycle at the next idle point. */
  deltaComplete?: boolean;
}

/** Record one turn's context. A message already recorded (a retry) changes nothing. */
export function recordTurn(ledger: Ledger, input: TurnInput): Ledger {
  if (ledger.messages.includes(input.messageId)) return ledger;
  const fresh = input.delivered.map(
    (d): LedgerEntry => ({
      id: d.id,
      delivery: d.delivery,
      ...(d.key === undefined ? {} : { key: d.key }),
      hash: d.hash,
      level: d.level,
      retrievable:
        d.level === "full" ||
        d.retrievable === true ||
        (input.resolvable && d.ref !== undefined),
      epoch: ledger.epoch,
      messageId: input.messageId,
    }),
  );
  const replaced = new Set(
    fresh.filter((e) => e.delivery === "turn").map((e) => e.id),
  );
  const entries = [
    ...ledger.entries.filter(
      (e) =>
        e.epoch === ledger.epoch &&
        !(e.delivery === "turn" && replaced.has(e.id)),
    ),
    ...fresh,
  ];
  return {
    ...ledger,
    entries,
    messages: [...ledger.messages, input.messageId].slice(-RECENT_MESSAGES),
    used: { ...ledger.used, tokens: ledger.used.tokens + input.tokens },
    turns: ledger.turns + 1,
    lastTurnAt: input.at,
    recycle:
      ledger.recycle ??
      (input.deltaComplete === false
        ? { reason: "drift_overflow", since: input.at }
        : null),
  };
}

/** A compaction completed: a new epoch; a pending opening becomes active. */
export function recordCompaction(ledger: Ledger): Ledger {
  return {
    ...ledger,
    epoch: ledger.epoch + 1,
    entries: [],
    opening: compacted(ledger.opening),
    used: { tokens: 0, compactions: ledger.used.compactions + 1 },
  };
}

/** The host resumed the session (a refresh, or a restart) supplying this opening. */
export function recordResume(
  ledger: Ledger,
  surface: Surface,
  supplied: StableSnapshot,
): Ledger {
  return { ...ledger, opening: resumed(surface, ledger.opening, supplied) };
}

/** Mark a recycle due (the host may also decide one itself). */
export function markRecycle(
  ledger: Ledger,
  reason: RecycleReason,
  at: string,
): Ledger {
  return ledger.recycle
    ? ledger
    : { ...ledger, recycle: { reason, since: at } };
}

/** A compaction was asked for in this epoch. */
export function markCompactAsked(ledger: Ledger): Ledger {
  return { ...ledger, compactAsked: ledger.epoch };
}

/** A recycle could not complete; the session goes on and recycles are held back for a while. */
export function markRecycleFailed(ledger: Ledger, at: string): Ledger {
  return { ...ledger, recycleFailed: at };
}

/**
 * The cumulative stable change as one once block, removed lines before
 * added ones, within `budget` tokens. The format is a neutral diff (`@ id`,
 * `- line`, `+ line`); its key is the delta's hash, so a further change sends
 * a new cumulative block. `complete` is false when lines were left out.
 */
export function deltaBlock(
  delta: StableDelta,
  options: { budget: number; rates?: TokenRates },
): { block: Block; complete: boolean } | null {
  if (delta.changes.length === 0) return null;
  const rates = options.rates ?? defaultTokenRates;
  const lines: { change: string; line: string }[] = [];
  for (const c of delta.changes)
    for (const l of c.removed) lines.push({ change: c.id, line: `- ${l}` });
  for (const c of delta.changes)
    for (const l of c.added) lines.push({ change: c.id, line: `+ ${l}` });
  const kept: typeof lines = [];
  const render = (ls: typeof lines) => {
    const out: string[] = [];
    for (const c of delta.changes) {
      const mine = ls.filter((l) => l.change === c.id);
      if (mine.length === 0 && c.kind === "changed") continue;
      out.push(
        `@ ${c.id}${c.kind === "changed" ? "" : ` (${c.kind})`}`,
        ...mine.map((l) => l.line),
      );
    }
    return out.join("\n");
  };
  for (const l of lines) {
    if (estimateTokens(render([...kept, l]), rates) > options.budget) break;
    kept.push(l);
  }
  const text = render(kept);
  return {
    block: {
      id: "stable.delta",
      source: "stable",
      delivery: "once",
      text,
      priority: Number.MAX_SAFE_INTEGER - 1,
      key: `stable-delta@${contentHash(render(lines))}`,
    },
    complete: kept.length === lines.length,
  };
}

export interface LedgerJson extends Omit<Ledger, "opening"> {
  opening: { active: [string, string][]; pending: [string, string][] | null };
}

export function ledgerToJson(ledger: Ledger): LedgerJson {
  return {
    ...ledger,
    opening: {
      active: [...ledger.opening.active],
      pending: ledger.opening.pending ? [...ledger.opening.pending] : null,
    },
  };
}

export function ledgerFromJson(json: unknown): Ledger {
  const j = json as LedgerJson;
  return {
    ...j,
    compactAsked: j.compactAsked ?? null,
    recycleFailed: j.recycleFailed ?? null,
    opening: {
      active: new Map(j.opening.active),
      pending: j.opening.pending ? new Map(j.opening.pending) : null,
    },
  };
}
