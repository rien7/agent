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
 *   on a retry.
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
 * Operations on one conversation run one at a time.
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
  type ContextScope,
  type ContextShares,
  type ContextSource,
  contentHash,
  type Decision,
  type DeliveredBlock,
  decide,
  delivered,
  deltaBlock,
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
  recordResume,
  recordTurn,
  type StableDelta,
  type StableSnapshot,
  type Surface,
  stableDelta,
  stableSnapshot,
  type TokenRates,
  type Trace,
  type TraceEvent,
  type TurnRecord,
  traceSession,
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
  /** Resume a session with a new opening (a refresh). Absent: refreshes become recycles. */
  resume?(request: OpenRequest & { session: string }): Promise<void>;
  /**
   * Whether this process holds the session (it opened or resumed it).
   * Absent: every recorded session is held. A recorded session it does not
   * hold (the process restarted) is resumed before use, or replaced by a
   * new one (a `restart` recycle) when it cannot be.
   */
  holds?(session: string): boolean;
  /** Start a turn with this exact text (and images). */
  send(request: {
    conversation: string;
    session: string;
    messageId: string;
    text: string;
    images?: readonly ImageInput[];
  }): Promise<void>;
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
      /** Exactly what was sent. */
      text: string;
      images: number;
      /** The turn's packing; null on a replay. */
      pack: PackFacts | null;
      /** The opening went with this message (first message, or again after a compaction). */
      opening: boolean;
      /** The stable context's drift, and whether its delta went out. */
      drift?: { changes: number; tokens: number; sent: boolean };
      /** Tokens the turn's context could use, and the epoch's total so far. */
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
  /** What the engine did; a throwing observer is ignored. */
  observe?: (event: ContextEvent) => void;
}

export interface SendResult {
  session: string;
  text: string;
  /** A retry: the recorded text was sent again. */
  replayed: boolean;
  packed: Packed | null;
  failed: Gathered["failed"];
}

export interface IdleResult {
  decision: Decision;
  /** What happened: `failed` when a recycle could not build its opening or open. */
  outcome: "none" | "done" | "failed" | "unsupported";
  session: string | null;
  failed?: Gathered["failed"] | string;
}

export interface ContextEngine {
  /** Open the conversation's session if it has none. */
  open(conversation: string, options?: { trigger?: string }): Promise<string>;
  /** Send a message; `images` go with it as the runtime's image input. The same id replays the recorded text and images. */
  send(
    conversation: string,
    message: { id: string; text: string; images?: readonly ImageInput[] },
  ): Promise<SendResult>;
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
  record(conversation: string, event: TraceEvent): Promise<void>;
  compacted(conversation: string): Promise<void>;
  /** A reference to its card, through the resolver of its kind. */
  resolve(
    ref: string,
    options: { conversation: string; cursor?: string; budget?: number },
  ): Promise<Resolved>;
  /** Bring the recall index up to date (also run at every idle point). Null without recall. */
  sync(): Promise<SyncResult | null>;
  /** Present when there are resolvers or recall: register them with every session (through the runtime adapter, scope `{ conversation }`). */
  readonly tools?: readonly ContextTool[];
  session(conversation: string): Promise<string | null>;
  ledger(conversation: string): Promise<Ledger | null>;
  trace(conversation: string): Promise<Trace | null>;
}

interface State {
  session: string;
  ledger: LedgerJson;
  /** The opening went with the first message: it goes again after a compaction. */
  first: Block | null;
  /** Stable block id → source, to keep a failed source's blocks out of the delta. */
  stableFrom: Record<string, string>;
  /** The drift measured at the last turn. */
  drift: StableDelta;
}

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

export function createContext(options: ContextOptions): ContextEngine {
  const { host, store, sources } = options;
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

  const load = async (c: string) =>
    ((await store.get(key.state(c))) as State | undefined) ?? null;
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

  function sink(conversation: string, session: string): SessionSink {
    return {
      record: (event) => {
        // Told as it happens, in the order the runtime said it: an observer
        // reading this beside the runtime's other events sees them in turn.
        tellRecorded(conversation, session, event);
        void lock(`trace/${conversation}`, async () => {
          const st = await load(conversation);
          if (st && st.session !== session) return;
          await applyRecord(conversation, session, event);
        });
      },
      compacted: () => {
        void lock(conversation, async () => {
          const st = await load(conversation);
          if (!st || st.session !== session) return;
          await save(conversation, {
            ...st,
            ledger: ledgerToJson(recordCompaction(ledgerFromJson(st.ledger))),
          });
          tell(() => ({ kind: "compacted", at: now(), conversation, session }));
        });
      },
    };
  }

  async function loadTrace(c: string, session: string): Promise<Trace> {
    const cached =
      traces.get(c) ?? ((await store.get(key.trace(c))) as Trace | undefined);
    return traceSession(cached ?? openTrace(c, session), session);
  }

  function tellRecorded(c: string, session: string, event: TraceEvent) {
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
    if (event.kind !== "text") await store.put(key.trace(c), next);
  }

  /** Build an opening. `strict`: any failed source aborts (a recycle keeps the old session instead). */
  async function buildOpening(
    conversation: string,
    opening: ContextScope["opening"] | undefined,
    observed: Observed,
    strict: boolean,
  ) {
    const scope: ContextScope = {
      conversation,
      now: now(),
      ...(opening ? { opening } : {}),
    };
    const g = await gather(sources, scope);
    if (strict && g.failed.length > 0)
      return { ok: false as const, failed: g.failed };
    const budget = budgetFor(host.surface, observed, options.shares);
    const packed = packStable(present(g.blocks), {
      budget: budget.stable,
      resolvable: fetchable,
      ...(options.renderer ? { renderer: options.renderer } : {}),
      ...(options.rates ? { rates: options.rates } : {}),
    });
    const stable = g.blocks.filter((b) => b.delivery === "stable");
    const stableFrom: Record<string, string> = {};
    for (const b of stable) stableFrom[b.id] = g.from.get(b.id) as string;
    return {
      ok: true as const,
      plan: planOpening(host.surface, packed.text),
      text: packed.text,
      packed,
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
      observed?: Observed;
    },
  ): Promise<
    | { ok: true; state: State }
    | { ok: false; failed: Gathered["failed"] | string }
  > {
    const opening = {
      reason,
      warm: extra.warm,
      ...(extra.previous ? { previous: extra.previous } : {}),
      ...(extra.trigger ? { trigger: extra.trigger } : {}),
    };
    const built = await buildOpening(
      conversation,
      opening,
      extra.observed ?? {},
      reason === "recycle",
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
      return { ok: false, failed };
    }
    const state: State = {
      session,
      ledger: ledgerToJson(openLedger(session, built.snapshot)),
      first: built.plan.kind === "first_message" ? built.plan.block : null,
      stableFrom: built.stableFrom,
      drift: NO_DRIFT,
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
      pack: factsOf(built.packed),
      failed: built.failed,
    }));
    ready = sink(conversation, session);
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
      const resumed = host.resume
        ? await resumeIn(conversation, st, {})
        : { ok: false as const, failed: "no resume" };
      if (resumed.ok) return (await load(conversation)) ?? st;
      const r = await recycleNow(conversation, st, "restart", true, {
        action: "recycle",
        reason: "restart",
        warm: true,
      });
      const next = r.outcome === "done" ? await load(conversation) : null;
      if (!next)
        throw new Error(
          `could not reopen a session: ${typeof r.failed === "string" ? r.failed : JSON.stringify(r.failed ?? null)}`,
        );
      return next;
    }
    const opened = await openSession(conversation, "new", {
      warm: false,
      ...(trigger ? { trigger } : {}),
    });
    if (!opened.ok)
      throw new Error(
        `could not open a session: ${typeof opened.failed === "string" ? opened.failed : JSON.stringify(opened.failed)}`,
      );
    return opened.state;
  }

  async function recycleNow(
    conversation: string,
    st: State,
    reason: RecycleReason,
    warm: boolean,
    decision: Decision,
  ): Promise<IdleResult> {
    const observed = host.observed(st.session);
    const opened = await openSession(conversation, "recycle", {
      warm,
      previous: st.session,
      observed,
    });
    if (!opened.ok) {
      const ledger = markRecycleFailed(
        markRecycle(ledgerFromJson(st.ledger), reason, now()),
        now(),
      );
      await save(conversation, { ...st, ledger: ledgerToJson(ledger) });
      return {
        decision,
        outcome: "failed",
        session: st.session,
        failed: opened.failed,
      };
    }
    await host.close(st.session).catch(() => {});
    return { decision, outcome: "done", session: opened.state.session };
  }

  /** Resume the recorded session with the current opening (a refresh, or after a restart). */
  async function resumeIn(
    conversation: string,
    st: State,
    observed: ReturnType<ContextHost["observed"]>,
  ): Promise<
    { ok: true } | { ok: false; failed: NonNullable<IdleResult["failed"]> }
  > {
    if (!host.resume) return { ok: false, failed: "no resume" };
    const built = await buildOpening(conversation, undefined, observed, true);
    if (!built.ok) return { ok: false, failed: built.failed };
    try {
      await host.resume({
        conversation,
        session: st.session,
        opening: built.plan,
        owns,
        sink: sink(conversation, st.session),
      });
    } catch (e) {
      return { ok: false, failed: String(e) };
    }
    await save(conversation, {
      ...st,
      ledger: ledgerToJson(
        recordResume(ledgerFromJson(st.ledger), host.surface, built.snapshot),
      ),
      first: built.plan.kind === "first_message" ? built.plan.block : null,
      stableFrom: built.stableFrom,
      drift: NO_DRIFT,
    });
    tell(() => ({
      kind: "resumed",
      at: now(),
      conversation,
      session: st.session,
      plan: built.plan.kind,
      text: built.text,
      pack: factsOf(built.packed),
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
          ? { decision, outcome: "done", session: st.session }
          : {
              decision,
              outcome: "failed",
              session: st.session,
              failed: r.failed,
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
        )) as (TurnRecord & { session: string }) | undefined;
        if (recorded) {
          const st = await ensure(conversation);
          await host.send({
            conversation,
            session: st.session,
            messageId: message.id,
            text: recorded.text,
            ...(recorded.images?.length ? { images: recorded.images } : {}),
          });
          tell(() => ({
            kind: "sent",
            at: now(),
            conversation,
            session: st.session,
            messageId: message.id,
            replayed: true,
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
            packed: null,
            failed: [],
          };
        }
        const st = await ensure(conversation, message.id);
        const ledger = ledgerFromJson(st.ledger);
        const at = now();
        const observed = host.observed(st.session);
        const budget = budgetFor(host.surface, observed, options.shares);
        const g = await gather(sources, { conversation, now: at });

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
        const db = deltaBlock(delta, {
          budget: budget.turnCap,
          ...(options.rates ? { rates: options.rates } : {}),
        });

        const h = held(ledger);
        const blocks: Block[] = present(g.blocks);
        if (db) blocks.push(db.block);
        const turnBudget = Math.max(
          0,
          Math.min(budget.turnCap, budget.turnTotal - ledger.used.tokens),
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
        if (packed.text) parts.push(packed.text);
        deliveredBlocks.push(...packed.delivered);
        parts.push(message.text);
        const text = parts.join(sep);

        const images = message.images?.length
          ? message.images.map((i) => ({ ...i }))
          : undefined;
        const record: TurnRecord & { session: string } = {
          messageId: message.id,
          at,
          text,
          ...(images ? { images } : {}),
          blocks: deliveredBlocks,
          session: st.session,
        };
        await store.put(key.turn(conversation, message.id), record);
        await prune(conversation, message.id);
        const deltaDeferred =
          db !== null && packed.omitted.some((o) => o.id === db.block.id);
        const next = recordTurn(ledger, {
          messageId: message.id,
          at,
          delivered: deliveredBlocks,
          tokens: packed.tokens,
          resolvable: false,
          ...(db && !deltaDeferred ? { deltaComplete: db.complete } : {}),
        });
        await save(conversation, {
          ...st,
          ledger: ledgerToJson(next),
          drift: delta,
        });
        await host.send({
          conversation,
          session: st.session,
          messageId: message.id,
          text,
          ...(images ? { images } : {}),
        });
        tell(() => ({
          kind: "sent",
          at,
          conversation,
          session: st.session,
          messageId: message.id,
          replayed: false,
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
          budget: { turn: turnBudget, used: ledger.used.tokens },
          failed: g.failed,
        }));
        return {
          session: st.session,
          text,
          replayed: false,
          packed,
          failed: g.failed,
        };
      }),

    idle: (conversation, e) =>
      lock(conversation, async () => {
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
          budget: budgetFor(host.surface, observed, options.shares),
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

    record: (conversation, event) =>
      lock(`trace/${conversation}`, async () => {
        const st = await load(conversation);
        tellRecorded(conversation, st?.session ?? "", event);
        await applyRecord(conversation, st?.session ?? "", event);
      }),

    compacted: (conversation) =>
      lock(conversation, async () => {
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
      }),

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
    ...(tools ? { tools } : {}),

    session: async (c) => (await load(c))?.session ?? null,
    ledger: async (c) => {
      const st = await load(c);
      return st ? ledgerFromJson(st.ledger) : null;
    },
    trace: async (c) =>
      traces.get(c) ??
      ((await store.get(key.trace(c))) as Trace | undefined) ??
      null,
  };
}

export * from "./defaults.ts";
export * from "./recall.ts";
