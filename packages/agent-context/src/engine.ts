/**
 * The context engine: blocks, packing, the surface, the ledger and the
 * lifecycle put together, so a host gives sources and a runtime and gets
 * context that is packed, delivered once, kept within budget, and carried
 * into a new session when the old one is recycled.
 *
 * The host supplies three ports:
 * - `ContextHost`: opens, resumes, prompts, compacts and closes sessions of
 *   its runtime (`oarHost` in `@rien7/agent/oar` implements it for oar);
 * - `ContextSource`s: where context comes from;
 * - `ContextStore`: where the engine keeps its state (ledger, turn records,
 *   trace) as JSON.
 *
 * Moments:
 * - `open` / the first `send`: every source is asked for an opening; stable
 *   and opening blocks are packed into it.
 * - `send`: sources are asked again; turn and once blocks the context does
 *   not already hold go before the message, with any stable change as a
 *   delta. The text sent is recorded with the message and replayed verbatim
 *   on a retry. What it carries is held only once its turn starts: at once
 *   when the host's `send` returns, or with `commit` when the host says the
 *   message is still waiting; `withdraw` when the model never gets it.
 * - `idle`: the lifecycle decides; the engine compacts, refreshes or
 *   recycles. A recycle builds the new opening first and keeps the old
 *   session when any source fails, so nothing is decided on unknown facts.
 * - `record` / `compacted`: the runtime's events as they happen.
 *
 * With resolvers or recall the engine has `tools` (resolve, search, read):
 * the host registers them with every session, and blocks whose ref has a
 * resolver may then be lowered without loss. Recall's index is synced at
 * every idle point.
 *
 * There is no handoff step. A recycled session opens from the same sources
 * as any other, with `scope.opening` saying it replaces one: the trace and
 * conversation sources then give where the work was.
 *
 * Operations on one conversation run one at a time, and only the engine
 * writes its state: what a host learns about a session (a turn that started,
 * a message that was dropped, a new session id) it tells through a call.
 *
 * `observe` sees what the engine did as `ContextEvent`s: sessions opened
 * and resumed (with what their opening packed), each send (which blocks
 * went out at which level, which were lowered or skipped, which sources
 * failed), idle decisions and their outcome, compactions, recall syncs, and
 * the runtime's events as recorded. It sees; it does not steer.
 */

import { type SyncResult, syncIndex } from "@rien7/agent-index";
import type { Aliases, Resolver } from "./core/index.ts";
import {
  applyTrace,
  type Block,
  type BlockProblem,
  budgetFor,
  type ContextLimits,
  type ContextScope,
  type ContextShares,
  type ContextSource,
  commitTurn,
  contentHash,
  type Decision,
  type DeliveredBlock,
  decide,
  delivered,
  deltaBlock,
  deltaTold,
  estimateTokens,
  type Gathered,
  gather,
  held,
  type ImageInput,
  type Ledger,
  type LedgerJson,
  type Level,
  type LifecycleEvent,
  type LifecyclePolicy,
  ledgerFromJson,
  ledgerToJson,
  markCompactAsked,
  markRecycle,
  markRecycleFailed,
  type Observed,
  type Omission,
  type OpeningPlan,
  type OpeningReason,
  onceKey,
  openLedger,
  openTrace,
  type Packed,
  packStable,
  packTurn,
  planOpening,
  type RecycleReason,
  type Renderer,
  recordCompaction,
  recordRestart,
  recordResume,
  recordTurnEnd,
  restoredBlock,
  type StableDelta,
  type StableSnapshot,
  type Surface,
  stableDelta,
  stableSnapshot,
  stageTurn,
  type TokenRates,
  type Trace,
  type TraceEvent,
  type TurnInput,
  type TurnRecord,
  traceRead,
  traceSession,
  traceTurn,
  withdrawTurn,
} from "./core/index.ts";
import { contextDefaults } from "./defaults.ts";
import {
  type ContextTool,
  contextTools,
  type Recall,
  type Resolved,
  resolverRegistry,
  type ToolBudgets,
} from "./recall.ts";
import { conversationCorpus } from "./sources/conversation.ts";

/** Capabilities the host owns, so the runtime's own versions are turned off. */
export interface Ownership {
  /** The host keeps the agent's memory: the runtime's background memory is turned off. */
  memory?: true;
  /** The host schedules the agent's future work: the runtime's own wake-up and cron tools are turned off. */
  schedule?: true;
}

/** Where a session's events go; given to the host with every open and resume. */
export interface SessionSink {
  record(event: TraceEvent): void;
  /** A compaction completed. */
  compacted(): void;
  /** The turn of a message whose `send` was pending started (`ContextEngine.commit`). */
  started(messageId: string): void;
  /** A message sent never got to the model, or was taken back out (`ContextEngine.withdraw`). */
  withdrawn(messageId: string): void;
}

export interface OpenRequest {
  conversation: string;
  opening: OpeningPlan;
  owns: Ownership;
  sink: SessionSink;
}

export interface ContextHost {
  readonly surface: Surface;
  /** Open a new session; returns its id. */
  open(request: OpenRequest): Promise<string>;
  /**
   * Resume a session with a new opening (a refresh). Absent: refreshes become
   * recycles. Returns the session's id when the runtime gave it another one.
   */
  // biome-ignore lint/suspicious/noConfusingVoidType: a host that has nothing to say returns nothing
  resume?(request: OpenRequest & { session: string }): Promise<string | void>;
  /**
   * Whether a failed resume means that the session cannot be used any more:
   * a new one takes its place. False: the error says nothing about the
   * session (the runtime did not start), so the call fails with it and the
   * session is tried again by the next one. Absent: every failure means it.
   */
  gone?(session: string, error: unknown): boolean;
  /**
   * Whether this process holds the session (it opened or resumed it).
   * Absent: every recorded session is held. A recorded session it does not
   * hold (the process restarted) is resumed before use, or replaced by a
   * new one (a `restart` recycle) when it cannot be.
   */
  holds?(session: string): boolean;
  /**
   * Start a turn with this exact text (and images). It returns when the turn
   * has started, or `{ pending: true }` when the message waits (behind a
   * running turn): the host then says how it went, with `ContextEngine.commit`
   * or `withdraw`, or through the session's sink. Not to be awaited in here:
   * they wait for the send. A throw means that the message was not taken.
   */
  send(request: {
    conversation: string;
    session: string;
    messageId: string;
    text: string;
    images?: readonly ImageInput[];
    // biome-ignore lint/suspicious/noConfusingVoidType: a host whose turn started has nothing to say
  }): Promise<{ pending: true } | void>;
  /** Ask for a compaction. Absent: never asked. */
  compact?(session: string): Promise<void>;
  close(session: string): Promise<void>;
  /** What the runtime last reported for the session. */
  observed(session: string): Observed;
}

/** One block that went out, as the engine packed it. */
export interface PlacedBlock {
  id: string;
  source: string;
  delivery: Block["delivery"];
  level: Level;
  /** Estimated tokens of what went out at that level. */
  tokens: number;
  /** Hash of the full text, whatever the level (`contentHash`). */
  hash: string;
  ref?: string;
  /** The block's full text (an observer decides whether to keep it). */
  text: string;
}

/** What one packing did. */
export interface PackFacts {
  /** Estimated tokens of the packed text. */
  tokens: number;
  placed: PlacedBlock[];
  omitted: Omission[];
  /** Turn blocks skipped: the context still holds the same content. */
  unchanged: string[];
  /** Once blocks skipped: the context still holds them. */
  already: string[];
  problems: BlockProblem[];
}

/** What the engine did, for `observe`. Times are ISO. */
export type ContextEvent =
  | {
      kind: "opened";
      at: string;
      conversation: string;
      session: string;
      reason: OpeningReason;
      warm: boolean;
      previous?: string;
      trigger?: string;
      /** How the opening reaches the runtime (`OpeningPlan.kind`). */
      plan: OpeningPlan["kind"];
      /** The opening's text. */
      text: string;
      pack: PackFacts;
      failed: Gathered["failed"];
    }
  /** A session could not be opened (a source failed on a recycle, or the host refused). */
  | {
      kind: "open_failed";
      at: string;
      conversation: string;
      reason: OpeningReason;
      failed: Gathered["failed"] | string;
    }
  /** The session was resumed with a new opening (a refresh, or after a restart). */
  | {
      kind: "resumed";
      at: string;
      conversation: string;
      session: string;
      plan: OpeningPlan["kind"];
      text: string;
      pack: PackFacts;
      failed: Gathered["failed"];
    }
  | {
      kind: "sent";
      at: string;
      conversation: string;
      session: string;
      messageId: string;
      /** The recorded text went again (a resend): nothing was packed. */
      replayed: boolean;
      /** Its turn has not started: `committed` or `withdrawn` follows. */
      pending?: true;
      /** Exactly what was sent. */
      text: string;
      images: number;
      /** The turn's packing; null on a replay. */
      pack: PackFacts | null;
      /** The opening went with this message (first message, or again after a compaction). */
      opening: boolean;
      /** The stable context's drift, and whether its delta went out. */
      drift?: { changes: number; tokens: number; sent: boolean };
      /** Tokens the turn's context could use, and the epoch's total so far; absent without a limit. */
      budget?: { turn: number; used: number };
      failed: Gathered["failed"];
    }
  | {
      kind: "decided";
      at: string;
      conversation: string;
      session: string | null;
      /** What asked: a turn's end, a tick, or the host (`recycle`). */
      event: "turn_end" | "tick" | "host";
      decision: Decision;
      outcome: IdleResult["outcome"];
      /** The session after it. */
      next: string | null;
      failed?: IdleResult["failed"];
    }
  | { kind: "compacted"; at: string; conversation: string; session: string }
  /** A pending message's turn started; or the model never got a message, and what it carried is not held. */
  | {
      kind: "committed" | "withdrawn";
      at: string;
      conversation: string;
      session: string;
      messageId: string;
    }
  | {
      kind: "synced";
      at: string;
      upserted: number;
      removed: number;
    }
  | { kind: "sync_failed"; at: string; error: string }
  /** A runtime event recorded into the trace. */
  | {
      kind: "recorded";
      at: string;
      conversation: string;
      session: string;
      event: TraceEvent;
    };

export interface ContextStore {
  get(key: string): Promise<unknown>;
  /** `undefined` removes the key. */
  put(key: string, value: unknown): Promise<void>;
}

export function memoryContextStore(): ContextStore & {
  data: Map<string, unknown>;
} {
  const data = new Map<string, unknown>();
  return {
    data,
    get: async (k) => structuredClone(data.get(k)),
    put: async (k, v) => {
      if (v === undefined) data.delete(k);
      else data.set(k, structuredClone(v));
    },
  };
}

export interface ContextOptions {
  host: ContextHost;
  sources: readonly ContextSource[];
  store: ContextStore;
  owns?: Ownership;
  policy?: Partial<LifecyclePolicy>;
  shares?: Partial<ContextShares>;
  /** Limits in tokens, in place of their shares; `Infinity`: none. */
  limits?: ContextLimits;
  /**
   * Sources a first session is not opened without: when one fails, the call
   * fails. (A recycle and a resume need every source.) Default: none.
   */
  required?: readonly string[];
  /**
   * How `opening` blocks reach a new session: packed into its opening with
   * the stable blocks, or, with `first_message`, once in front of the first
   * message that starts a turn. There they survive a resume with a new
   * opening, and read as what was said, not as instructions. Default:
   * contextDefaults.context.openingBlocks.
   */
  openingBlocks?: "opening" | "first_message";
  renderer?: Renderer;
  rates?: TokenRates;
  /** Resolvers by ref kind: their refs can be fetched with `engine.tools`. */
  resolvers?: readonly Resolver[];
  /** Search over every conversation, synced at idle points. */
  recall?: Recall;
  /** Short reference aliases (`m` → `chat:message`); refs are shown short where a resolver can find them. */
  aliases?: Aliases;
  toolBudgets?: Partial<ToolBudgets>;
  /**
   * The host registers `engine.tools` with its sessions, so lowered blocks
   * whose ref has a resolver lose nothing. Default: true when there are tools (computed).
   */
  resolvable?: boolean;
  now?: () => string;
  /** Between the context and the user's text. Default: contextDefaults.context.separator. */
  separator?: string;
  /** Turn records kept per conversation (to replay a resend); older ones are removed. Default: contextDefaults.context.keepTurns. */
  keepTurns?: number;
  /**
   * The trace is stored at most this long after it changed, its changes
   * together, and at once when a turn ends: what a crash may take of it.
   * 0: every change is stored as it comes. Default: contextDefaults.context.traceMs.
   */
  traceMs?: number;
  /** Call `fn` once in `ms`; returns what calls it off. Default: a timer that does not keep the process running. */
  after?: (ms: number, fn: () => void) => () => void;
  /** What the engine did; a throwing observer is ignored. */
  observe?: (event: ContextEvent) => void;
  /** Only the runtime's events, as the trace records them (`observe`'s `recorded`): costs nothing else, so a host can always listen. A throwing listener is ignored. */
  onRecord?: (event: TraceEvent, of: { session: string }) => void;
}

export interface SendResult {
  session: string;
  text: string;
  /** A retry: the recorded text was sent again. */
  replayed: boolean;
  /** Its turn has not started (`ContextHost.send`). */
  pending: boolean;
  packed: Packed | null;
  failed: Gathered["failed"];
}

export interface IdleResult {
  decision: Decision;
  /** What happened: `failed` when a recycle could not build its opening or open. */
  outcome: "none" | "done" | "failed" | "unsupported";
  session: string | null;
  failed?: Gathered["failed"] | string;
  /** The error behind `failed`, as thrown. */
  error?: unknown;
}

/** Why a turn does not go on in a new session, and the same in words. */
export type NotRenewed = {
  ok: false;
  /**
   * - `fresh`: the session was new and the turn had done nothing: its own input is too large.
   * - `unrecorded`: the trace may not have every call of the turn (the host records none, or a process ended meanwhile).
   * - `unlisted`: its calls cannot be shown in full: too many, or no source gives them (`traceSource`).
   * - `failed`: the opening could not be built, or the session not opened.
   */
  why: "fresh" | "unrecorded" | "unlisted" | "failed";
  reason: string;
};

export interface ContextEngine {
  /** Open the conversation's session if it has none. */
  open(conversation: string, options?: { trigger?: string }): Promise<string>;
  /** Send a message; `images` go with it as the runtime's image input. The same id replays the recorded text and images. */
  send(
    conversation: string,
    message: { id: string; text: string; images?: readonly ImageInput[] },
  ): Promise<SendResult>;
  /**
   * The turn of a message whose `send` was pending started: the context holds
   * what it carried. One that is not pending (already started, or sent before
   * a restart) changes nothing.
   */
  commit(conversation: string, messageId: string): Promise<void>;
  /**
   * The model never got this message, or the runtime took it back out of the
   * context (at any time after its `send`): what it carried goes out again.
   * Sent again under the same id, it is packed anew.
   */
  withdraw(conversation: string, messageId: string): Promise<void>;
  /**
   * Take over a session the engine did not open (from before the host used
   * it), as one that opened with the stable context as it stands and holds
   * nothing else. `lastTurnAt`: when its last turn ended, for its idle time.
   * False when the conversation already has a session.
   */
  adopt(
    conversation: string,
    session: string,
    options?: { lastTurnAt?: string },
  ): Promise<boolean>;
  /** An idle point: a turn ended (`queued`: input waits), or a periodic tick. */
  idle(
    conversation: string,
    event: { kind: "turn_end"; queued: boolean } | { kind: "tick" },
  ): Promise<IdleResult>;
  /** The host needs a new session now (it changed the model or runtime, or cannot resume). */
  recycle(
    conversation: string,
    reason: Extract<RecycleReason, "switch" | "restart">,
  ): Promise<IdleResult>;
  /**
   * The turn of this message ended because the context was too large for it.
   * Replace the session with one whose opening lists everything the turn did
   * (`traceSource`), so that sending the message again goes on from there.
   * Refused, with the session as it was, when that would not help or cannot
   * be promised.
   */
  renew(
    conversation: string,
    messageId: string,
  ): Promise<{ ok: true; session: string } | NotRenewed>;
  record(conversation: string, event: TraceEvent): Promise<void>;
  compacted(conversation: string): Promise<void>;
  /** A reference to its card, through the resolver of its kind. */
  resolve(
    ref: string,
    options: { conversation: string; cursor?: string; budget?: number },
  ): Promise<Resolved>;
  /** Bring the recall index up to date (also run at every idle point). Null without recall. */
  sync(): Promise<SyncResult | null>;
  /** Store what was put off (`traceMs`): before the store is closed. */
  flush(): Promise<void>;
  /** Present when there are resolvers or recall: register them with every session (through the runtime adapter, scope `{ conversation }`). */
  readonly tools?: readonly ContextTool[];
  session(conversation: string): Promise<string | null>;
  ledger(conversation: string): Promise<Ledger | null>;
  /** With every runtime event told to its sink before this call. */
  trace(conversation: string): Promise<Trace | null>;
}

interface State {
  session: string;
  /** The id it was opened with, where a resume gave it another (`ContextScope.session`). */
  openedAs?: string;
  ledger: LedgerJson;
  /** The opening went with the first message: it goes again after a compaction. */
  first: Block | null;
  /** The opening blocks that go with the first message, and the message that took them (`openingBlocks`). */
  opens?: { block: Block; with: string | null } | null;
  /** Stable block id → source (this session's, also of blocks added since it opened), to know what a failed source leaves unknown. */
  stableFrom: Record<string, string>;
  /** The drift measured at the last turn. */
  drift: StableDelta;
  /** The session was opened for this message's turn to go on in, and it was not sent yet. */
  resend?: string;
}

const openedAs = (st: State) => st.openedAs ?? st.session;

/** A turn's context as stored: with what the ledger needs to record it again. */
type StoredTurn = TurnRecord & {
  session: string;
  tokens?: number;
  /** What of it is its session's opening, at its start: characters of the text, and blocks. Another session has its own. */
  lead?: { chars: number; blocks: number };
};

interface Failure {
  failed: Gathered["failed"] | string;
  /** What the turn that goes on did is not in the opening in full. */
  unlisted?: boolean;
  error?: unknown;
}

const failure = (what: string, r: Partial<Failure>) =>
  new Error(
    `${what}: ${typeof r.failed === "string" ? r.failed : JSON.stringify(r.failed ?? null)}`,
    r.error === undefined ? undefined : { cause: r.error },
  );

const NO_DRIFT: StableDelta = { changes: [], driftTokens: 0 };
const key = {
  state: (c: string) => `context/${c}`,
  turn: (c: string, m: string) => `context/${c}/turn/${m}`,
  turns: (c: string) => `context/${c}/turns`,
  trace: (c: string) => `context/${c}/trace`,
};

/** A conversation's trace as the engine stored it, without an engine (a finished worker's, say); null: none. */
export async function readTrace(
  store: ContextStore,
  conversation: string,
): Promise<Trace | null> {
  return (
    ((await store.get(key.trace(conversation))) as Trace | undefined) ?? null
  );
}

const timer = (ms: number, fn: () => void) => {
  const t = setTimeout(fn, ms);
  (t as { unref?: () => void }).unref?.();
  return () => clearTimeout(t);
};

export function createContext(options: ContextOptions): ContextEngine {
  const { host, store, sources } = options;
  const after = options.after ?? timer;
  const traceMs = options.traceMs ?? contextDefaults.context.traceMs;
  const owns = options.owns ?? {};
  const now = options.now ?? (() => new Date().toISOString());
  const sep = options.separator ?? contextDefaults.context.separator;
  const keepTurns = Math.max(
    1,
    options.keepTurns ?? contextDefaults.context.keepTurns,
  );
  /** Keep the newest `keepTurns` turn records of a conversation (called under its lock). */
  const prune = async (conversation: string, id: string) => {
    const list = (
      ((await store.get(key.turns(conversation))) as string[] | undefined) ?? []
    ).filter((x) => x !== id);
    list.push(id);
    for (const old of list.splice(0, Math.max(0, list.length - keepTurns)))
      await store.put(key.turn(conversation, old), undefined);
    await store.put(key.turns(conversation), list);
  };
  const ids = new Set<string>();
  for (const s of sources) {
    if (ids.has(s.id)) throw new Error(`duplicate source id: ${s.id}`);
    ids.add(s.id);
  }
  const required = new Set(options.required ?? []);
  for (const id of required)
    if (!ids.has(id)) throw new Error(`required source ${id} is not a source`);
  const openingFirst =
    (options.openingBlocks ?? contextDefaults.context.openingBlocks) ===
    "first_message";
  const budgetOf = (observed: Observed) =>
    budgetFor(host.surface, observed, options.shares, options.limits);
  const registry =
    options.resolvers && options.resolvers.length > 0
      ? resolverRegistry(options.resolvers, options.aliases)
      : null;
  const recall = options.recall ?? null;
  const tools =
    registry || recall
      ? contextTools({
          registry,
          recall,
          ...(options.toolBudgets ? { budgets: options.toolBudgets } : {}),
        })
      : null;
  const resolvable = options.resolvable ?? tools !== null;
  /** The event is built only when someone observes (packing facts hash every block). */
  const tell = (make: () => ContextEvent) => {
    if (!options.observe) return;
    try {
      options.observe(make());
    } catch {
      // An observer does not change what happens.
    }
  };
  const rates = options.rates;
  const factsOf = (p: Packed): PackFacts => ({
    tokens: p.tokens,
    placed: p.placed.map(({ block, level }) => ({
      id: block.id,
      source: block.source,
      delivery: block.delivery,
      level,
      tokens:
        level === "full"
          ? estimateTokens(block.text, rates)
          : level === "summary"
            ? estimateTokens(block.summary ?? "", rates)
            : 0,
      hash: contentHash(block.text),
      ...(block.ref === undefined ? {} : { ref: block.ref }),
      text: block.text,
    })),
    omitted: p.omitted.map((o) => ({ ...o })),
    unchanged: [...p.unchanged],
    already: [...p.already],
    problems: p.problems.map((x) => ({ ...x })),
  });
  const mergeFacts = (a: PackFacts, b: PackFacts | null): PackFacts =>
    b
      ? {
          tokens: a.tokens + b.tokens,
          placed: [...a.placed, ...b.placed],
          omitted: [...a.omitted, ...b.omitted],
          unchanged: [...a.unchanged, ...b.unchanged],
          already: [...a.already, ...b.already],
          problems: [...a.problems, ...b.problems],
        }
      : a;
  let syncing: Promise<SyncResult | null> | null = null;
  const sync = (): Promise<SyncResult | null> => {
    if (!recall) return Promise.resolve(null);
    if (!syncing)
      syncing = syncIndex(
        recall.index,
        conversationCorpus(recall.archive, {
          ...(recall.source ? { source: recall.source } : {}),
        }),
      )
        .then(
          (r) => {
            if (r.upserted.length || r.removed.length)
              tell(() => ({
                kind: "synced",
                at: now(),
                upserted: r.upserted.length,
                removed: r.removed.length,
              }));
            return r;
          },
          (e: unknown) => {
            tell(() => ({
              kind: "sync_failed",
              at: now(),
              error: e instanceof Error ? e.message : String(e),
            }));
            throw e;
          },
        )
        .finally(() => {
          syncing = null;
        });
    return syncing;
  };
  const queues = new Map<string, Promise<unknown>>();
  const traces = new Map<string, Trace>();

  function lock<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const prev = queues.get(name) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const settled = run.catch(() => {});
    queues.set(name, settled);
    void settled.then(() => {
      if (queues.get(name) === settled) queues.delete(name);
    });
    return run;
  }

  /** Messages this process sent whose turn has not started, per conversation. */
  const waiting = new Map<string, Set<string>>();
  const wait = (c: string, id: string) =>
    waiting.set(c, (waiting.get(c) ?? new Set()).add(id));
  const settled = (c: string, id: string) => {
    const ids = waiting.get(c);
    ids?.delete(id);
    if (ids?.size === 0) waiting.delete(c);
  };
  /** Sessions this process opened or resumed. */
  const seen = new Set<string>();

  /** The state; what an earlier process left pending counts as withdrawn (nobody will say how it went). */
  const load = async (c: string): Promise<State | null> => {
    const st = ((await store.get(key.state(c))) as State | undefined) ?? null;
    if (!st) return null;
    const pending = st.ledger.pending ?? [];
    const here = waiting.get(c);
    const ours = pending.filter((p) => here?.has(p.messageId));
    return ours.length === pending.length
      ? st
      : { ...st, ledger: { ...st.ledger, pending: ours } };
  };
  const save = (c: string, s: State) => store.put(key.state(c), s);

  const fetchable = (b: Block) =>
    resolvable &&
    b.ref !== undefined &&
    registry !== null &&
    registry.owns(b.ref);

  /** Refs shown short where they can be found again. */
  const present = (blocks: readonly Block[]): Block[] =>
    registry && options.aliases
      ? blocks.map((b) => {
          if (b.ref === undefined && b.refs === undefined) return b;
          const out: Block = { ...b };
          if (b.ref !== undefined) out.ref = registry.short(b.ref);
          if (b.refs !== undefined)
            out.refs = b.refs.map((r) => registry.short(r));
          return out;
        })
      : [...blocks];

  /** `of.session` may change: a resume can give the session another id. */
  function sink(conversation: string, of: { session: string }): SessionSink {
    /** Change the state of this session; a session that was replaced is ignored. */
    const change = (fn: () => Promise<void>) =>
      void lock(conversation, async () => {
        const st = await load(conversation);
        if (st?.session === of.session) await fn();
      });
    return {
      record: (event) => {
        // Told as it happens, in the order the runtime said it: an observer
        // reading this beside the runtime's other events sees them in turn.
        tellRecorded(conversation, of.session, event);
        void lock(`trace/${conversation}`, async () => {
          const st = await load(conversation);
          if (st && st.session !== of.session) return;
          await applyRecord(conversation, of.session, event);
        });
        if (event.kind === "turn_ended")
          change(() => turnEnded(conversation, event.at));
      },
      compacted: () => change(() => compactedIn(conversation)),
      started: (id) => change(() => commitIn(conversation, id)),
      withdrawn: (id) => change(() => withdrawIn(conversation, id)),
    };
  }

  // The steps below run under the conversation's lock.

  async function turnEnded(conversation: string, at: string) {
    const st = await load(conversation);
    if (!st) return;
    const ledger = ledgerFromJson(st.ledger);
    const next = recordTurnEnd(ledger, at);
    if (next.lastTurnAt !== ledger.lastTurnAt)
      await save(conversation, { ...st, ledger: ledgerToJson(next) });
  }

  async function compactedIn(conversation: string) {
    const st = await load(conversation);
    if (!st) return;
    await save(conversation, {
      ...st,
      ledger: ledgerToJson(recordCompaction(ledgerFromJson(st.ledger))),
    });
    tell(() => ({
      kind: "compacted",
      at: now(),
      conversation,
      session: st.session,
    }));
  }

  /** The state once a pending message's turn started; null: it is not pending. */
  function committed(st: State, id: string): State | null {
    const ledger = ledgerFromJson(st.ledger);
    const turn = ledger.pending.find((p) => p.messageId === id);
    if (!turn) return null;
    const { opens } = st;
    const took =
      opens?.with === null &&
      turn.entries.some((e) => e.key === opens.block.key);
    return {
      ...st,
      ledger: ledgerToJson(commitTurn(ledger, id)),
      ...(opens && took ? { opens: { ...opens, with: id } } : {}),
    };
  }

  async function commitIn(conversation: string, messageId: string) {
    const st = await load(conversation);
    settled(conversation, messageId);
    const next = st && committed(st, messageId);
    if (!next) return;
    await save(conversation, next);
    tell(() => ({
      kind: "committed",
      at: now(),
      conversation,
      session: next.session,
      messageId,
    }));
  }

  async function withdrawIn(conversation: string, messageId: string) {
    const st = await load(conversation);
    settled(conversation, messageId);
    // The record is what the model saw, and it saw nothing: sent again, it is packed anew.
    await store.put(key.turn(conversation, messageId), undefined);
    if (!st) return;
    const ledger = ledgerFromJson(st.ledger);
    const next = withdrawTurn(ledger, messageId);
    if (next === ledger) return;
    await save(conversation, {
      ...st,
      ledger: ledgerToJson(next),
      ...(st.opens?.with === messageId
        ? { opens: { ...st.opens, with: null } }
        : {}),
    });
    tell(() => ({
      kind: "withdrawn",
      at: now(),
      conversation,
      session: st.session,
      messageId,
    }));
  }

  /**
   * Hand one message to the host. What it carries is pending first, so a
   * crash (or a throw) on the way leaves nothing held that may not have
   * arrived. A message already recorded (a retry) changes nothing.
   */
  async function deliver(
    conversation: string,
    st: State,
    input: TurnInput,
    message: { text: string; images?: readonly ImageInput[] },
    again: boolean,
  ): Promise<boolean> {
    const id = input.messageId;
    await inTrace(conversation, async () => {
      const trace = await loadTrace(conversation, st.session);
      traces.set(conversation, traceTurn(trace, id, again));
      // What is stored says that the turn ended: not once it goes on.
      if (trace.turn?.id !== id || !trace.turn.ended) return;
      unsaved.add(conversation);
      await saveTrace(conversation);
    });
    const send = () =>
      host.send({
        conversation,
        session: st.session,
        messageId: id,
        text: message.text,
        ...(message.images?.length ? { images: message.images } : {}),
      });
    const ledger = ledgerFromJson(st.ledger);
    if (ledger.messages.includes(id)) {
      await send();
      return false;
    }
    const { resend: _, ...sent } = st;
    const staged: State = {
      ...sent,
      ledger: ledgerToJson(stageTurn(ledger, input)),
    };
    wait(conversation, id);
    try {
      await save(conversation, staged);
      if ((await send())?.pending) {
        // Which turn the next calls are of is not known here.
        await inTrace(conversation, async () => {
          const { turn: _, ...trace } = await loadTrace(
            conversation,
            st.session,
          );
          traces.set(conversation, trace);
        });
        return true;
      }
    } catch (e) {
      settled(conversation, id);
      await save(conversation, {
        ...st,
        ledger: ledgerToJson(withdrawTurn(ledger, id)),
      });
      throw e;
    }
    settled(conversation, id);
    await save(conversation, committed(staged, id) ?? staged);
    return false;
  }

  const inTrace = <T>(c: string, fn: () => Promise<T>) =>
    lock(`trace/${c}`, fn);

  async function loadTrace(c: string, session: string): Promise<Trace> {
    const cached = traces.get(c);
    if (cached) return traceSession(cached, session);
    const stored = (await store.get(key.trace(c))) as Trace | undefined;
    return traceSession(
      stored ? traceRead(stored) : openTrace(c, session),
      session,
    );
  }

  function tellRecorded(c: string, session: string, event: TraceEvent) {
    try {
      options.onRecord?.(event, { session });
    } catch {
      // A listener does not change what happens.
    }
    tell(() => ({
      kind: "recorded",
      at: now(),
      conversation: c,
      session,
      event,
    }));
  }

  async function applyRecord(c: string, session: string, event: TraceEvent) {
    const next = applyTrace(await loadTrace(c, session), event);
    traces.set(c, next);
    if (event.kind === "text") return;
    unsaved.add(c);
    if (event.kind === "turn_ended" || traceMs <= 0) await saveTrace(c);
    // From the first change on: more of them do not put it off further.
    else if (!saving.has(c))
      saving.set(
        c,
        after(traceMs, () => {
          saving.delete(c);
          // One that fails is stored with the next change, or by `flush`.
          void lock(`trace/${c}`, () => saveTrace(c)).catch(() => {});
        }),
      );
  }

  /** Conversations whose trace changed since it was stored, and when that is due. */
  const unsaved = new Set<string>();
  const saving = new Map<string, () => void>();
  /** Store the trace as it is now, if it changed. Under the trace's lock. */
  async function saveTrace(c: string) {
    if (!unsaved.has(c)) return;
    saving.get(c)?.();
    saving.delete(c);
    await store.put(key.trace(c), traces.get(c));
    unsaved.delete(c);
  }

  /** Build an opening. `strict`: any failed source aborts (a recycle keeps the old session instead). */
  async function buildOpening(
    conversation: string,
    opening: ContextScope["opening"] | undefined,
    observed: Observed,
    strict: boolean,
    /** The session it is for, when there is one already. */
    session?: string,
    /** What the turn that goes on did has to be in it. */
    listed = false,
  ) {
    const budget = budgetOf(observed);
    const scope: ContextScope = {
      conversation,
      now: now(),
      window: budget.window,
      ...(session === undefined ? {} : { session }),
      ...(opening ? { opening } : {}),
    };
    const g = await gather(sources, scope);
    const missing = strict
      ? g.failed
      : g.failed.filter((f) => required.has(f.source));
    if (missing.length > 0)
      return {
        ok: false as const,
        failed: g.failed,
        error: g.errors.get((missing[0] as { source: string }).source),
      };
    const pack = (blocks: readonly Block[], tokens: number) =>
      packStable(present(blocks), {
        budget: tokens,
        resolvable: fetchable,
        ...(options.renderer ? { renderer: options.renderer } : {}),
        ...(options.rates ? { rates: options.rates } : {}),
      });
    const apart = (b: Block) => openingFirst && b.delivery === "opening";
    const packed = pack(
      g.blocks.filter((b) => !apart(b)),
      budget.stable,
    );
    // What goes with the first message uses what the opening left of its budget.
    const first = g.blocks.some(apart)
      ? pack(g.blocks.filter(apart), Math.max(0, budget.stable - packed.tokens))
      : null;
    if (listed) {
      const list = [...packed.placed, ...(first?.placed ?? [])].find(
        (p) => p.level === "full" && p.block.turn === opening?.resend,
      );
      // Beside the budget, and no larger than all of it.
      if (!list || estimateTokens(list.block.text, rates) > budget.stable)
        return {
          ok: false as const,
          failed: list
            ? "what the turn already did is too much to show"
            : "no source shows what the turn already did",
          unlisted: true,
        };
    }
    const block: Block | null = first?.text
      ? {
          id: "opening.first",
          source: "opening",
          delivery: "once",
          text: first.text,
          key: `opening-first@${contentHash(first.text)}`,
        }
      : null;
    const stable = g.blocks.filter((b) => b.delivery === "stable");
    const stableFrom: Record<string, string> = {};
    for (const b of stable) stableFrom[b.id] = g.from.get(b.id) as string;
    return {
      ok: true as const,
      plan: planOpening(host.surface, packed.text),
      text: packed.text,
      pack: () => mergeFacts(factsOf(packed), first && factsOf(first)),
      opens: block ? { block, with: null } : null,
      snapshot: stableSnapshot(stable),
      stableFrom,
      failed: g.failed,
    };
  }

  async function openSession(
    conversation: string,
    reason: OpeningReason,
    extra: {
      warm: boolean;
      previous?: string;
      trigger?: string;
      /** The message whose turn goes on in it. */
      resend?: string | undefined;
      observed?: Observed;
    },
  ): Promise<{ ok: true; state: State } | ({ ok: false } & Failure)> {
    const opening = {
      reason,
      warm: extra.warm,
      ...(extra.previous ? { previous: extra.previous } : {}),
      ...(extra.trigger ? { trigger: extra.trigger } : {}),
      ...(extra.resend ? { resend: extra.resend } : {}),
    };
    const did = extra.resend
      ? (await inTrace(conversation, () => loadTrace(conversation, "")))?.turn
      : undefined;
    const built = await buildOpening(
      conversation,
      opening,
      extra.observed ?? {},
      reason === "recycle",
      undefined,
      did !== undefined && did.calls.length > 0,
    );
    if (!built.ok) {
      tell(() => ({
        kind: "open_failed",
        at: now(),
        conversation,
        reason,
        failed: built.failed,
      }));
      return built;
    }
    let session: string;
    const pending: TraceEvent[] = [];
    let ready: SessionSink | null = null;
    const early: SessionSink = {
      record: (e) => (ready ? ready.record(e) : pending.push(e)),
      compacted: () => ready?.compacted(),
      started: (id) => ready?.started(id),
      withdrawn: (id) => ready?.withdrawn(id),
    };
    try {
      session = await host.open({
        conversation,
        opening: built.plan,
        owns,
        sink: early,
      });
    } catch (e) {
      const failed = e instanceof Error ? e.message : String(e);
      tell(() => ({
        kind: "open_failed",
        at: now(),
        conversation,
        reason,
        failed,
      }));
      return { ok: false, failed, error: e };
    }
    seen.add(session);
    const state: State = {
      session,
      ledger: ledgerToJson(openLedger(session, built.snapshot)),
      first: built.plan.kind === "first_message" ? built.plan.block : null,
      opens: built.opens,
      stableFrom: built.stableFrom,
      drift: NO_DRIFT,
      ...(extra.resend ? { resend: extra.resend } : {}),
    };
    await save(conversation, state);
    tell(() => ({
      kind: "opened",
      at: now(),
      conversation,
      session,
      reason,
      warm: extra.warm,
      ...(extra.previous ? { previous: extra.previous } : {}),
      ...(extra.trigger ? { trigger: extra.trigger } : {}),
      plan: built.plan.kind,
      text: built.text,
      pack: built.pack(),
      failed: built.failed,
    }));
    ready = sink(conversation, { session });
    for (const e of pending.splice(0)) ready.record(e);
    return { ok: true, state };
  }

  async function ensure(
    conversation: string,
    trigger?: string,
  ): Promise<State> {
    const st = await load(conversation);
    if (st) {
      if (!host.holds || host.holds(st.session)) return st;
      // Nothing was sent in one opened for a turn to go on in, and resumed it
      // would not say what that turn did.
      const resumed = st.resend
        ? { ok: false as const, keep: false, failed: "not resumed" }
        : await resumeIn(conversation, st, {});
      if (resumed.ok) return (await load(conversation)) ?? st;
      // The session is not at fault: it is tried again by the next call.
      if (resumed.keep)
        throw failure(`could not resume session ${st.session}`, resumed);
      const opened = await replace(conversation, st, true);
      if (!opened.ok) throw failure("could not reopen a session", opened);
      return opened.state;
    }
    const opened = await openSession(conversation, "new", {
      warm: false,
      ...(trigger ? { trigger } : {}),
    });
    if (!opened.ok) throw failure("could not open a session", opened);
    return opened.state;
  }

  /** Open a new session in place of this one, then close it. Failing leaves it as it was. */
  async function replace(
    conversation: string,
    st: State,
    warm: boolean,
    resend = st.resend,
  ) {
    const opened = await openSession(conversation, "recycle", {
      warm,
      previous: st.session,
      resend,
      observed: host.observed(st.session),
    });
    if (opened.ok) await host.close(st.session).catch(() => {});
    return opened;
  }

  async function recycleNow(
    conversation: string,
    st: State,
    reason: RecycleReason,
    warm: boolean,
    decision: Decision,
  ): Promise<IdleResult> {
    const opened = await replace(conversation, st, warm);
    if (opened.ok)
      return { decision, outcome: "done", session: opened.state.session };
    // What the host asked for stays due; anything else is decided again from the facts.
    const ledger = ledgerFromJson(st.ledger);
    const due =
      reason === "switch" || reason === "restart"
        ? markRecycle(ledger, reason, now())
        : ledger;
    await save(conversation, {
      ...st,
      ledger: ledgerToJson(markRecycleFailed(due, now())),
    });
    return {
      decision,
      outcome: "failed",
      session: st.session,
      failed: opened.failed,
      ...(opened.error === undefined ? {} : { error: opened.error }),
    };
  }

  /** Resume the recorded session with the current opening (a refresh, or after a restart). */
  async function resumeIn(
    conversation: string,
    st: State,
    observed: ReturnType<ContextHost["observed"]>,
  ): Promise<{ ok: true } | ({ ok: false; keep: boolean } & Failure)> {
    if (!host.resume) return { ok: false, keep: false, failed: "no resume" };
    const built = await buildOpening(
      conversation,
      undefined,
      observed,
      true,
      openedAs(st),
    );
    if (!built.ok) return { ...built, keep: true };
    const of = { session: st.session };
    let session: string;
    try {
      session =
        (await host.resume({
          conversation,
          session: st.session,
          opening: built.plan,
          owns,
          sink: sink(conversation, of),
        })) || st.session;
    } catch (e) {
      return {
        ok: false,
        keep: host.gone ? !host.gone(st.session, e) : false,
        failed: e instanceof Error ? e.message : String(e),
        error: e,
      };
    }
    const ledger = recordResume(
      seen.has(st.session)
        ? ledgerFromJson(st.ledger)
        : recordRestart(ledgerFromJson(st.ledger)),
      host.surface,
      built.snapshot,
    );
    seen.add(session);
    await save(conversation, {
      ...st,
      session,
      ...(session === openedAs(st) ? {} : { openedAs: openedAs(st) }),
      ledger: ledgerToJson({
        ...ledger,
        session,
        // It could be resumed after all.
        recycle: ledger.recycle?.reason === "restart" ? null : ledger.recycle,
      }),
      first: built.plan.kind === "first_message" ? built.plan.block : null,
      stableFrom: built.stableFrom,
      drift: NO_DRIFT,
    });
    if (session !== st.session) {
      of.session = session;
      // The same session under another name: what it was doing is still open.
      await lock(`trace/${conversation}`, async () => {
        const trace = await loadTrace(conversation, st.session);
        const renamed = { ...trace, session };
        traces.set(conversation, renamed);
        unsaved.add(conversation);
        await saveTrace(conversation);
      });
    }
    tell(() => ({
      kind: "resumed",
      at: now(),
      conversation,
      session,
      plan: built.plan.kind,
      text: built.text,
      pack: built.pack(),
      failed: built.failed,
    }));
    return { ok: true };
  }

  async function apply(
    conversation: string,
    st: State,
    decision: Decision,
  ): Promise<IdleResult> {
    const ledger = ledgerFromJson(st.ledger);
    switch (decision.action) {
      case "none":
      case "wait":
        return { decision, outcome: "none", session: st.session };
      case "compact": {
        if (!host.compact)
          return { decision, outcome: "unsupported", session: st.session };
        await save(conversation, {
          ...st,
          ledger: ledgerToJson(markCompactAsked(ledger)),
        });
        const session = st.session;
        // Outside the conversation's lock: the compaction reports back through the sink.
        queueMicrotask(() => void host.compact?.(session).catch(() => {}));
        return { decision, outcome: "done", session };
      }
      case "refresh": {
        if (!host.resume)
          return recycleNow(conversation, st, "drift", true, decision);
        const r = await resumeIn(conversation, st, host.observed(st.session));
        return r.ok
          ? {
              decision,
              outcome: "done",
              session: (await load(conversation))?.session ?? st.session,
            }
          : {
              decision,
              outcome: "failed",
              session: st.session,
              failed: r.failed,
              ...(r.error === undefined ? {} : { error: r.error }),
            };
      }
      case "recycle":
        return recycleNow(
          conversation,
          st,
          decision.reason,
          decision.warm,
          decision,
        );
    }
  }

  /** Tell what an idle point decided and did; returns the result. */
  function told(
    conversation: string,
    event: "turn_end" | "tick" | "host",
    before: string | null,
    r: IdleResult,
  ): IdleResult {
    tell(() => ({
      kind: "decided",
      at: now(),
      conversation,
      session: before,
      event,
      decision: r.decision,
      outcome: r.outcome,
      next: r.session,
      ...(r.failed === undefined ? {} : { failed: r.failed }),
    }));
    return r;
  }

  return {
    open: (conversation, o) =>
      lock(
        conversation,
        async () => (await ensure(conversation, o?.trigger)).session,
      ),

    send: (conversation, message) =>
      lock(conversation, async () => {
        const recorded = (await store.get(
          key.turn(conversation, message.id),
        )) as StoredTurn | undefined;
        const st = await ensure(
          conversation,
          recorded ? undefined : message.id,
        );
        const ledger = ledgerFromJson(st.ledger);
        // In the session it was packed for, exactly as it was. Another one
        // lacks its own opening and what that session held besides: there it
        // goes behind them.
        if (
          recorded &&
          (recorded.session === st.session ||
            ledger.messages.includes(message.id))
        ) {
          // Not in the ledger (the first try failed): recorded again as what
          // it carried.
          const pending = await deliver(
            conversation,
            st,
            {
              messageId: message.id,
              at: now(),
              delivered: recorded.blocks,
              tokens: recorded.tokens ?? 0,
              resolvable: false,
            },
            recorded,
            true,
          );
          tell(() => ({
            kind: "sent",
            at: now(),
            conversation,
            session: st.session,
            messageId: message.id,
            replayed: true,
            ...(pending ? { pending } : {}),
            text: recorded.text,
            images: recorded.images?.length ?? 0,
            pack: null,
            opening: false,
            failed: [],
          }));
          return {
            session: st.session,
            text: recorded.text,
            replayed: true,
            pending,
            packed: null,
            failed: [],
          };
        }
        const at = now();
        const observed = host.observed(st.session);
        const budget = budgetOf(observed);
        const g = await gather(sources, {
          conversation,
          now: at,
          window: budget.window,
          session: openedAs(st),
        });

        // The current stable context; a failed source keeps what the session opened with.
        const failed = new Set(g.failed.map((f) => f.source));
        const current = new Map(stableSnapshot(g.blocks));
        for (const [id, text] of ledger.opening.active)
          if (failed.has(st.stableFrom[id] ?? "")) current.set(id, text);
        const delta = stableDelta(
          ledger.opening.active,
          current as StableSnapshot,
          options.rates,
        );
        // Told of a change, and a source it may be about cannot be read: what
        // the model was told stands. A delta without that part would take it
        // back, since the newest one counts alone.
        const unknown =
          deltaTold(ledger) &&
          Object.values(st.stableFrom).some((source) => failed.has(source));
        const stableFrom = { ...st.stableFrom };
        for (const b of g.blocks)
          if (b.delivery === "stable")
            stableFrom[b.id] = g.from.get(b.id) as string;
        const db = deltaBlock(unknown ? NO_DRIFT : delta, {
          budget: budget.turnCap,
          ...(options.rates ? { rates: options.rates } : {}),
        });

        const lead = recorded?.lead ?? { chars: 0, blocks: 0 };
        const said = recorded
          ? {
              text: recorded.text.slice(lead.chars),
              blocks: recorded.blocks.slice(lead.blocks),
              images: recorded.images,
            }
          : { text: message.text, blocks: [], images: message.images };
        const h = held(ledger);
        // What the message has in it does not go beside it, not in a newer version either.
        const has = new Set(said.blocks.map((b) => b.key ?? b.id));
        const blocks: Block[] = present(g.blocks).filter(
          (b) => !has.has(b.delivery === "once" ? onceKey(b) : b.id),
        );
        // Of a change that is gone again the model is told too.
        const change =
          db?.block ?? (deltaTold(ledger) && !unknown ? restoredBlock() : null);
        if (change) blocks.push(change);
        const used = ledger.pending.reduce(
          (n, p) => n + p.tokens,
          ledger.used.tokens,
        );
        const turnBudget = Math.max(
          0,
          Math.min(budget.turnCap, budget.turnTotal - used) -
            (recorded?.tokens ?? 0),
        );
        const packed = packTurn(blocks, {
          budget: turnBudget,
          held: h,
          resolvable: fetchable,
          ...(options.renderer ? { renderer: options.renderer } : {}),
          ...(options.rates ? { rates: options.rates } : {}),
        });

        // An opening that went with the first message goes again once the context lost it.
        const parts: string[] = [];
        const deliveredBlocks: DeliveredBlock[] = [];
        const withOpening = st.first !== null && !h.once.has(onceKey(st.first));
        if (st.first && withOpening) {
          parts.push(st.first.text);
          deliveredBlocks.push(delivered(st.first, "full"));
        }
        if (st.opens?.with === null) {
          parts.push(st.opens.block.text);
          deliveredBlocks.push(delivered(st.opens.block, "full"));
        }
        const opened = {
          chars: parts.reduce((n, p) => n + p.length + sep.length, 0),
          blocks: deliveredBlocks.length,
        };
        if (packed.text) parts.push(packed.text);
        deliveredBlocks.push(...packed.delivered, ...said.blocks);
        parts.push(said.text);
        const text = parts.join(sep);

        const images = said.images?.length
          ? said.images.map((i) => ({ ...i }))
          : undefined;
        // Part of the message, like its text: not context the epoch's limit is for.
        const tokens = packed.tokens - packed.outside + (recorded?.tokens ?? 0);
        const record: StoredTurn = {
          messageId: message.id,
          at,
          text,
          ...(images ? { images } : {}),
          blocks: deliveredBlocks,
          session: st.session,
          tokens,
          ...(opened.chars > 0 ? { lead: opened } : {}),
        };
        await store.put(key.turn(conversation, message.id), record);
        await prune(conversation, message.id);
        const deltaDeferred =
          db !== null && packed.omitted.some((o) => o.id === db.block.id);
        const pending = await deliver(
          conversation,
          { ...st, stableFrom, drift: unknown ? st.drift : delta },
          {
            messageId: message.id,
            at,
            delivered: deliveredBlocks,
            tokens,
            resolvable: false,
            ...(db && !deltaDeferred ? { deltaComplete: db.complete } : {}),
          },
          { text, ...(images ? { images } : {}) },
          recorded !== undefined,
        );
        tell(() => ({
          kind: "sent",
          at,
          conversation,
          session: st.session,
          messageId: message.id,
          replayed: recorded !== undefined,
          ...(pending ? { pending } : {}),
          text,
          images: images?.length ?? 0,
          pack: factsOf(packed),
          opening: withOpening,
          ...(delta.changes.length > 0
            ? {
                drift: {
                  changes: delta.changes.length,
                  tokens: delta.driftTokens,
                  sent: db !== null && !deltaDeferred,
                },
              }
            : {}),
          ...(Number.isFinite(turnBudget)
            ? { budget: { turn: turnBudget, used } }
            : {}),
          failed: g.failed,
        }));
        return {
          session: st.session,
          text,
          replayed: recorded !== undefined,
          pending,
          packed,
          failed: g.failed,
        };
      }),

    commit: (conversation, messageId) =>
      lock(conversation, () => commitIn(conversation, messageId)),

    withdraw: (conversation, messageId) =>
      lock(conversation, () => withdrawIn(conversation, messageId)),

    adopt: (conversation, session, o) =>
      lock(conversation, async () => {
        if (await load(conversation)) return false;
        const built = await buildOpening(
          conversation,
          undefined,
          {},
          true,
          session,
        );
        if (!built.ok)
          throw failure(`could not take over session ${session}`, built);
        await save(conversation, {
          session,
          ledger: ledgerToJson({
            ...openLedger(session, built.snapshot),
            lastTurnAt: o?.lastTurnAt ?? null,
          }),
          first: built.plan.kind === "first_message" ? built.plan.block : null,
          stableFrom: built.stableFrom,
          drift: NO_DRIFT,
        });
        return true;
      }),

    idle: (conversation, e) =>
      lock(conversation, async () => {
        if (e.kind === "turn_end") await turnEnded(conversation, now());
        const st = await load(conversation);
        const event: LifecycleEvent =
          e.kind === "tick"
            ? { kind: "tick", at: now() }
            : { kind: "turn_end", at: now(), queued: e.queued };
        if (!st)
          return {
            decision: { action: "none" },
            outcome: "none",
            session: null,
          };
        const observed = host.observed(st.session);
        const decision = decide({
          event,
          ledger: ledgerFromJson(st.ledger),
          surface: host.surface,
          budget: budgetOf(observed),
          drift: st.drift,
          observed,
          ...(options.policy ? { policy: options.policy } : {}),
        });
        // Recall catches up at every idle point, outside the conversation's lock.
        if (e.kind === "turn_end" && !e.queued)
          queueMicrotask(() => void sync().catch(() => {}));
        return told(
          conversation,
          e.kind,
          st.session,
          await apply(conversation, st, decision),
        );
      }),

    recycle: (conversation, reason) =>
      lock(conversation, async () => {
        const st = await load(conversation);
        const decision: Decision = { action: "recycle", reason, warm: true };
        if (!st) {
          const opened = await openSession(conversation, "new", {
            warm: false,
          });
          return told(
            conversation,
            "host",
            null,
            opened.ok
              ? { decision, outcome: "done", session: opened.state.session }
              : {
                  decision,
                  outcome: "failed",
                  session: null,
                  failed: opened.failed,
                  ...(opened.error === undefined
                    ? {}
                    : { error: opened.error }),
                },
          );
        }
        return told(
          conversation,
          "host",
          st.session,
          await recycleNow(conversation, st, reason, true, decision),
        );
      }),

    renew: async (conversation, messageId) => {
      // What the failed turn reported comes first, its end included.
      await inTrace(conversation, async () => {});
      return lock(conversation, async () => {
        const not = (why: NotRenewed["why"], reason: string): NotRenewed => ({
          ok: false,
          why,
          reason,
        });
        const st = await load(conversation);
        const turn = st
          ? (
              await inTrace(conversation, () =>
                loadTrace(conversation, st.session),
              )
            ).turn
          : undefined;
        if (!st || turn?.id !== messageId || !turn.ended || turn.partial)
          return not(
            "unrecorded",
            "what the turn already did is not known in full",
          );
        const ledger = ledgerFromJson(st.ledger);
        if (
          turn.calls.every((c) => c.session !== st.session) &&
          ledger.messages.every((m) => m === messageId)
        )
          return not(
            "fresh",
            "the session was new, so the turn's own input is too large",
          );
        const opened = await replace(conversation, st, true, messageId);
        if (!opened.ok)
          return opened.unlisted
            ? not("unlisted", String(opened.failed))
            : not("failed", failure("no new session", opened).message);
        const { session } = opened.state;
        told(conversation, "host", st.session, {
          decision: { action: "recycle", reason: "overflow", warm: true },
          outcome: "done",
          session,
        });
        return { ok: true, session };
      });
    },

    record: (conversation, event) =>
      lock(`trace/${conversation}`, async () => {
        const st = await load(conversation);
        tellRecorded(conversation, st?.session ?? "", event);
        await applyRecord(conversation, st?.session ?? "", event);
        if (event.kind === "turn_ended")
          void lock(conversation, () => turnEnded(conversation, event.at));
      }),

    compacted: (conversation) =>
      lock(conversation, () => compactedIn(conversation)),

    resolve: async (ref, o) => {
      if (!registry) return { ok: false, error: "unknown_kind" };
      return registry.resolve(ref, {
        scope: { conversation: o.conversation },
        budget:
          o.budget ??
          options.toolBudgets?.card ??
          contextDefaults.toolBudgets.card,
        ...(o.cursor === undefined ? {} : { cursor: o.cursor }),
      });
    },

    sync,
    async flush() {
      const of = "trace/";
      // Also those with an event still on its way in.
      const all = new Set(unsaved);
      for (const name of queues.keys())
        if (name.startsWith(of)) all.add(name.slice(of.length));
      await Promise.all([...all].map((c) => lock(of + c, () => saveTrace(c))));
    },
    ...(tools ? { tools } : {}),

    session: async (c) => (await load(c))?.session ?? null,
    ledger: async (c) => {
      const st = await load(c);
      return st ? ledgerFromJson(st.ledger) : null;
    },
    // After what the runtime said before this, which may still be waiting to be recorded.
    trace: (c) =>
      inTrace(
        c,
        async () =>
          traces.get(c) ??
          ((await store.get(key.trace(c))) as Trace | undefined) ??
          null,
      ),
  };
}

export * from "./defaults.ts";
export * from "./recall.ts";
