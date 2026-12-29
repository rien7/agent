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
 * A message on its way is not in the context yet: what it carries is
 * `pending` (`stageTurn`) until its turn starts (`commitTurn`) or the model
 * turns out never to get it (`withdrawTurn`). Pending counts as not held, so
 * a message packed behind it carries the same again.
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
  /** The context nears the window and the runtime cannot compact it. */
  | "window"
  /** A turn outgrew the session's context, and goes on in a new one (`engine.renew`). */
  | "overflow"
  /** The host restarted and cannot resume the session. */
  | "restart"
  /** The host changed what the session runs on (model, runtime). */
  | "switch";

/** What a message carries whose turn has not started. */
export interface PendingTurn {
  messageId: string;
  at: string;
  /** Their epoch is the one they were packed in; a commit gives them its own. */
  entries: LedgerEntry[];
  tokens: number;
  deltaComplete?: boolean;
}

export interface Ledger {
  session: string;
  epoch: number;
  opening: OpeningState;
  /** This epoch's deliveries: every once key, the latest delivery of each turn block. */
  entries: LedgerEntry[];
  /** Messages sent whose turn has not started, in the order they were sent. */
  pending: PendingTurn[];
  /** Recent message ids with a record, so a retry keeps the first one. */
  messages: string[];
  /** Turn and once tokens sent this epoch, and completed compactions this session. */
  used: { tokens: number; compactions: number };
  turns: number;
  /** When the last turn ended, or was sent while no end is known (`recordTurnEnd`). */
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
    pending: [],
    messages: [],
    used: { tokens: 0, compactions: 0 },
    turns: 0,
    lastTurnAt: null,
    recycle: null,
    compactAsked: null,
    recycleFailed: null,
  };
}

/** The block that tells the stable context's change (`deltaBlock`, `restoredBlock`). */
export const stableDeltaId = "stable.delta";
/** Its key when nothing differs from the opening any more. */
export const stableRestoredKey = "stable-delta@none";

/**
 * What packing may skip: this epoch's deliveries the model has in full or can
 * fetch. Of a turn block and of the stable delta only the latest delivery
 * counts, and it does not while a pending message carries another one: that
 * one may or may not come to replace it.
 */
export function held(ledger: Ledger): Held {
  const once = new Set<string>();
  const turn = new Map<string, string>();
  let delta: string | null = null;
  for (const e of ledger.entries) {
    if (e.epoch !== ledger.epoch) continue;
    if (e.id === stableDeltaId) {
      delta = e.retrievable ? (e.key ?? null) : null;
      continue;
    }
    if (!e.retrievable) continue;
    if (e.delivery === "once" && e.key !== undefined) once.add(e.key);
    else if (e.delivery === "turn") turn.set(e.id, e.hash);
  }
  for (const p of ledger.pending)
    for (const e of p.entries) {
      if (e.id === stableDeltaId) {
        if (e.key !== delta) delta = null;
      } else if (e.delivery === "turn" && turn.get(e.id) !== e.hash)
        turn.delete(e.id);
    }
  if (delta !== null) once.add(delta);
  return { once, turn };
}

/**
 * Whether the model was told of a stable change that it has not been told is
 * gone (or a pending message may tell it so).
 */
export function deltaTold(ledger: Ledger): boolean {
  const told = (e: LedgerEntry | undefined) =>
    e !== undefined && e.key !== stableRestoredKey;
  const ours = (e: LedgerEntry) => e.id === stableDeltaId;
  return (
    told(
      ledger.entries.filter((e) => ours(e) && e.epoch === ledger.epoch).at(-1),
    ) || ledger.pending.some((p) => told(p.entries.find(ours)))
  );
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

const entriesOf = (ledger: Ledger, input: TurnInput) =>
  input.delivered.map(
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

/** Record one turn's context. A message already recorded (a retry) changes nothing. */
export function recordTurn(ledger: Ledger, input: TurnInput): Ledger {
  if (ledger.messages.includes(input.messageId)) return ledger;
  return commitTurn(stageTurn(ledger, input), input.messageId);
}

/**
 * A message is on its way: what it carries is pending. Sent again while
 * pending, the later one counts; one already committed changes nothing.
 */
export function stageTurn(ledger: Ledger, input: TurnInput): Ledger {
  if (ledger.messages.includes(input.messageId)) return ledger;
  return {
    ...ledger,
    pending: [
      ...ledger.pending.filter((p) => p.messageId !== input.messageId),
      {
        messageId: input.messageId,
        at: input.at,
        entries: entriesOf(ledger, input),
        tokens: input.tokens,
        ...(input.deltaComplete === undefined
          ? {}
          : { deltaComplete: input.deltaComplete }),
      },
    ],
  };
}

/** A pending message's turn started: the context holds what it carried. Not pending: nothing changes. */
export function commitTurn(ledger: Ledger, messageId: string): Ledger {
  const turn = ledger.pending.find((p) => p.messageId === messageId);
  if (!turn) return ledger;
  // In the epoch it starts in: a compaction before its turn did not take it.
  const fresh = turn.entries.map((e) => ({ ...e, epoch: ledger.epoch }));
  const replaced = new Set(
    fresh.filter((e) => e.delivery === "turn").map((e) => e.id),
  );
  return {
    ...ledger,
    pending: ledger.pending.filter((p) => p !== turn),
    entries: [
      ...ledger.entries.filter(
        (e) =>
          e.epoch === ledger.epoch &&
          !(e.delivery === "turn" && replaced.has(e.id)),
      ),
      ...fresh,
    ],
    messages: [...ledger.messages, messageId].slice(-RECENT_MESSAGES),
    used: { ...ledger.used, tokens: ledger.used.tokens + turn.tokens },
    turns: ledger.turns + 1,
    lastTurnAt: later(ledger.lastTurnAt, turn.at),
    recycle:
      ledger.recycle ??
      (turn.deltaComplete === false
        ? { reason: "drift_overflow", since: turn.at }
        : null),
  };
}

/**
 * The model never got this message, or the runtime took it back out of the
 * context: what it carried is not held. It may be sent again.
 */
export function withdrawTurn(ledger: Ledger, messageId: string): Ledger {
  if (
    !ledger.messages.includes(messageId) &&
    !ledger.pending.some((p) => p.messageId === messageId)
  )
    return ledger;
  return {
    ...ledger,
    pending: ledger.pending.filter((p) => p.messageId !== messageId),
    entries: ledger.entries.filter((e) => e.messageId !== messageId),
    messages: ledger.messages.filter((m) => m !== messageId),
  };
}

/** A turn ended: idle time counts from here. */
export function recordTurnEnd(ledger: Ledger, at: string): Ledger {
  return { ...ledger, lastTurnAt: later(ledger.lastTurnAt, at) };
}

const later = (a: string | null, b: string) =>
  a !== null && !(Date.parse(b) > Date.parse(a)) ? a : b;

/**
 * The session goes on in another process than the one that wrote the ledger.
 * What was in flight may or may not have arrived, and a compaction may have
 * gone unseen: nothing delivered counts as held.
 */
export function recordRestart(ledger: Ledger): Ledger {
  return {
    ...ledger,
    pending: [],
    entries: ledger.entries.map((e) => ({ ...e, retrievable: false })),
  };
}

/**
 * A compaction completed: a new epoch; a pending opening becomes active.
 * Pending messages were not in the context, so it took nothing of theirs.
 */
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
  const opening = resumed(surface, ledger.opening, supplied);
  if (opening.active === ledger.opening.active) return { ...ledger, opening };
  // Deltas told so far were measured against an opening the model no longer has.
  const ours = (e: LedgerEntry) => e.id !== stableDeltaId;
  return {
    ...ledger,
    opening,
    entries: ledger.entries.filter(ours),
    pending: ledger.pending.map((p) => ({
      ...p,
      entries: p.entries.filter(ours),
    })),
  };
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
      id: stableDeltaId,
      source: "stable",
      delivery: "once",
      text,
      priority: Number.MAX_SAFE_INTEGER - 1,
      key: `stable-delta@${contentHash(render(lines))}`,
    },
    complete: kept.length === lines.length,
  };
}

/** Tells that nothing differs from the opening any more, after a delta said something did. */
export function restoredBlock(): Block {
  return {
    id: stableDeltaId,
    source: "stable",
    delivery: "once",
    text: "= opening",
    priority: Number.MAX_SAFE_INTEGER - 1,
    key: stableRestoredKey,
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
    pending: j.pending ?? [],
    compactAsked: j.compactAsked ?? null,
    recycleFailed: j.recycleFailed ?? null,
    opening: {
      active: new Map(j.opening.active),
      pending: j.opening.pending ? new Map(j.opening.pending) : null,
    },
  };
}
