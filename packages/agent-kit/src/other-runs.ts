/**
 * An agent's runs beside its main one, as the agent has them: what each is
 * given (`RunSpec`), its conversation and its run, where its calls are asked
 * about, and what is kept of it. When they open and close is `runs.ts`'.
 * Not exported by the package.
 *
 * What another run has of its own is under keys with its name: its record at
 * `runs/<agent>/<run>`, the rest at `kv/<agent>/runs/<run>/…`, its context
 * where every conversation's is.
 */

import { type ContextStore, memoryContextStore } from "@rien7/agent-context";
import type { Inbox, InboxText } from "@rien7/agent-inbox";
import {
  type CancelOptions,
  type CancelOutcome,
  kvRunStore,
  memoryRunStore,
  type Run,
  type RunActivity,
  type RunRecord,
  type RunStore,
  type RunWork,
  type Turn,
  type WakeCounts,
} from "@rien7/agent-run";
import {
  type AskAnswer,
  type CallOutcome,
  fail,
  resultText,
} from "@rien7/agent-tools";
import type { RunState } from "./activity.ts";
import {
  type AgentOptions,
  type AgentParts,
  type AgentRun,
  type ConversationSpec,
  capabilitiesOf,
  contextStoreOf,
  eraseKv,
  type Given,
  kvOf,
  type openConversation,
  type Share,
} from "./agent.ts";
import { wrapApprove } from "./approvals.ts";
import { kitDefaults } from "./defaults.ts";
import { classifyOf, type DrivenRun, driveRun, lateRun } from "./drive.ts";
import { keySegment, segmentName } from "./keys.ts";
import { ownStreamOf, type RunOf, runView, saidElsewhere } from "./run-view.ts";
import { keepRuns, type OpenedRun, UnknownRun, type Wanted } from "./runs.ts";
import { type AgentWatch, watchAgent } from "./telemetry.ts";
import type {
  ApplyHeld,
  ApprovalRequest,
  Approve,
  Assembled,
  KeyValue,
  RunSpec,
  Runs,
  ToolEntry,
  TurnScope,
} from "./types.ts";

export interface OtherRuns {
  /** Ask about a call of a run's, or of a worker of its. */
  approve(run: string, r: ApprovalRequest): Promise<AskAnswer>;
  apply(run: string, ...held: Parameters<ApplyHeld>): Promise<void>;
  turns(): TurnScope[];
  open(): AgentRun[];
  openRun(run: string): Promise<AgentRun>;
  call(run: string, name: string, input: unknown): Promise<CallOutcome>;
  forget(run: string): Promise<void>;
  changed(): Promise<void>;
  poke(): void;
  states(): RunState[];
  /** Who has this request of the runtime's. */
  asked(request: string): Pick<DrivenRun, "answer"> | undefined;
  /** Cancel what one of them lists; undefined: none does. */
  cancel(
    work: RunWork,
    how: CancelOptions,
    main: Run,
  ): CancelOutcome | undefined;
  /** Say what wakes they had, before any run decides. */
  recount(): Promise<void>;
  start(): void;
  close(options?: { forget?: boolean }): Promise<void>;
}

interface Opened extends OpenedRun {
  api: AgentRun;
  turn(): TurnScope | null;
  stop(): Promise<void>;
  call: Assembled["call"];
  apply: ApplyHeld;
  driven: DrivenRun;
}

/** Nobody to ask: what would be asked is refused. */
const nobody: Approve = Object.assign(async () => "deny" as const, {
  knowsOnlyFor: true as const,
});

/** A held call whose run is not there any more. */
export async function gone(
  held: Parameters<ApplyHeld>[0],
  how: Parameters<ApplyHeld>[1],
): Promise<void> {
  if (how.gone) return how.gone();
  const result = fail(
    "not_found",
    `the conversation this call to ${held.tool} was made in is not there any more`,
  );
  await how.tell({ result, text: resultText(result) });
}

/**
 * A run's record, without what became another's: a turn for a stream that is
 * now for another run is not done again here, and what it was given is unread
 * again, so it wakes the run it is for.
 */
export function ownTurns(
  store: RunStore,
  o: { inbox: Inbox; agent: string; run: string | null; of: RunOf },
): RunStore {
  async function isOurs(t: Turn): Promise<boolean> {
    for (const id of t.focus) {
      const st = await o.inbox.stream(id);
      if (st && o.of(st) !== o.run) return false;
    }
    return true;
  }
  return {
    put: (r) => store.put(r),
    async get() {
      const had = await store.get();
      if (!had) return null;
      const { next, ...rec } = had;
      const lost: Turn[] = [];
      const kept = async (t: Turn | undefined | null) => {
        if (!t || (await isOurs(t))) return true;
        lost.push(t);
        return false;
      };
      const out: RunRecord = {
        ...rec,
        turn: (await kept(rec.turn)) ? rec.turn : null,
        ...(next && (await kept(next.turn)) ? { next } : {}),
      };
      for (const t of lost)
        for (const s of t.read ?? [])
          if (await o.inbox.stream(s.stream))
            await o.inbox.unseen(o.agent, s.stream, s.from);
      return out;
    },
  };
}

/** The same as data; functions, and what is no plain data, by identity. */
function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((x, i) => same(x, b[i]));
  if (!isPlain(a) || !isPlain(b)) return false;
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].every((k) =>
    same(a[k], b[k]),
  );
}
const isPlain = (v: unknown): v is Record<string, unknown> =>
  v !== null &&
  typeof v === "object" &&
  [Object.prototype, null].includes(Object.getPrototypeOf(v));

const namesOf = (entries: readonly ToolEntry[] | undefined) =>
  (entries ?? []).flatMap((e) =>
    "run" in e
      ? [e.name]
      : (typeof e.tools === "function" ? e.tools() : e.tools).map(
          (t) => t.name,
        ),
  );

const lists = (a: RunActivity, work: RunWork) =>
  "taskId" in work
    ? a.tasks.some((t) => t.taskId === work.taskId)
    : a.background?.name === work.name &&
      (work.startedAt === undefined ||
        a.background.startedAt === work.startedAt);

export function otherRuns(d: {
  options: AgentOptions;
  runs: Runs;
  /** The main run's. */
  conversation: string;
  /** The host's, as it gave it. */
  given: Approve | undefined;
  agent: AgentParts;
  parts: Pick<Assembled, "classify" | "agentPerMinute" | "mayWrite">;
  words: InboxText;
  counts: WakeCounts;
  report(error: unknown): void;
  open(
    spec: ConversationSpec,
    share: Share,
    watch: AgentWatch,
  ): ReturnType<typeof openConversation>;
}): OtherRuns {
  const { options: o, runs, agent, given } = d;
  const { inbox, runOf: of } = agent;
  const id = keySegment(o.id);
  const classify = classifyOf(o, d.parts);
  /** What the host said last of each. */
  const specs = new Map<string, RunSpec>();
  /** For a host without a store: what a run closed with, for when it opens again. */
  const records = new Map<string, RunStore>();
  const contexts = new Map<string, ContextStore>();
  /** Those whose record has something to go on with. */
  let left: string[] = [];
  let started: () => void = () => undefined;
  const ready = new Promise<void>((r) => {
    started = r;
  });
  const offs: (() => void)[] = [];

  const conversationOf = (run: string, spec: RunSpec | undefined) =>
    spec?.conversation ?? `${d.conversation}/run/${run}`;
  const nameOf = (run: string) => `${o.id}/run/${run}`;
  /** Where their records are: in the host's table, else in the storage it gives by namespace; null: in memory. */
  const rows: { kv: KeyValue; at: string } | null = o.store
    ? { kv: o.store, at: `runs/${id}/` }
    : o.kv
      ? { kv: kvOf(o, `${id}/runs`), at: "" }
      : null;
  const kvAt = (run: string) => `${id}/runs/${keySegment(run)}`;
  const kept = <V>(map: Map<string, V>, key: string, make: () => V): V => {
    const had = map.get(key);
    if (had) return had;
    const made = make();
    map.set(key, made);
    return made;
  };

  async function specOf(run: string): Promise<RunSpec | null> {
    const spec = (await runs.spec(run)) ?? null;
    if (spec) specs.set(run, spec);
    else specs.delete(run);
    return spec;
  }

  /** A run's own wakes, by its name whatever its conversation is called. */
  function countsOf(run: string, conversation: string): WakeCounts {
    const me = conversationOf(run, undefined);
    return {
      used: (_, wakes) => d.counts.used(me, wakes),
      counted: (_, state) => d.counts.counted(me, state),
      onFreed: (l) =>
        d.counts.onFreed((by) => l(by === me ? conversation : by)),
    };
  }

  /** Where a run is told what became of what it asked: the agent and system members, no outside chat. */
  async function ownStream(run: string): Promise<string> {
    const stream = ownStreamOf(o.id, run);
    if (!(await inbox.stream(stream)))
      await inbox.saveStream({
        id: stream,
        kind: "run",
        members: [{ id: o.id, kind: "agent" }],
        bindings: [],
      });
    return stream;
  }

  async function approve(run: string, r: ApprovalRequest): Promise<AskAnswer> {
    const asks = (specs.get(run) ?? (await specOf(run)))?.asks;
    // Its own streams are where those are who should not decide this.
    const where = r.run === undefined ? (r.where ?? asks?.where) : asks?.where;
    if (!given || where === undefined) return "deny";
    // A worker's: the crew says for whom, and where it is told.
    if (r.run !== undefined) return given({ ...r, where });
    return given({
      ...r,
      where,
      principal: r.principal ?? asks?.principal ?? nameOf(run),
      as: nameOf(run),
      home: await ownStream(run),
      stop: r.stop ?? (async () => keeper.get(run)?.stop()),
    });
  }

  function partsFor(run: string, spec: RunSpec): Given[] {
    const names = new Set(spec.plugins);
    for (const name of names) {
      const g = agent.given.find((x) => x.by === name);
      if (!g) throw new Error(`run ${run}: there is no plugin ${name}`);
      if (!g.runs)
        throw new Error(
          `run ${run}: plugin ${name} does not say that it can be used in several conversations (\`runs\`)`,
        );
    }
    return [
      ...agent.given.filter((g) => names.has(g.by)),
      { by: "host", part: capabilitiesOf(spec), runs: true, own: true },
    ];
  }

  async function open(run: string, heard: () => void): Promise<Opened> {
    const spec = await specOf(run);
    if (!spec) throw new UnknownRun(run);
    const conversation = conversationOf(run, spec);
    for (const c of agent.conversations)
      if (c.id === conversation)
        throw new Error(`run ${run}: conversation ${c.id} is another's`);
    const late = lateRun({ agent: o.id, conversation, run });
    const view = runView(inbox, {
      agent: o.id,
      run,
      of,
      turn: () => late.turn()?.turn,
    });
    const said = saidElsewhere({
      inbox,
      agent: o.id,
      run,
      of,
      kv: kvOf(o, `${kvAt(run)}/told`),
      focus: late.focus,
      chat: spec.chat,
      text: d.words,
    });
    /** As the host says now; null: it is no run any more. */
    let now: RunSpec | null = spec;
    const itsApprove = wrapApprove(given ?? nobody, (r) => approve(run, r));
    const watch = watchAgent(o.telemetry, { agent: o.id, conversation, run });
    const runtime = spec.runtime ?? o.runtime;
    let applying = 0;
    const undo: (() => unknown)[] = [
      () => watch.close(),
      () => agent.dropMounts(run),
    ];
    try {
      const share: Share = {
        run,
        inbox: view,
        given: partsFor(run, spec),
        mounts: agent.mountsFor(run),
        ...(spec.allowTool
          ? { allows: (t) => spec.allowTool?.(t) ?? true }
          : {}),
        taken({ own, ...t }) {
          if (now === spec) return false;
          if (!now) return true;
          return own
            ? !namesOf(now.tools).includes(t.name)
            : !now.plugins.includes(t.plugin) || now.allowTool?.(t) === false;
        },
        ...(spec.toolPolicies ? { policies: spec.toolPolicies } : {}),
        approve: itsApprove,
        runtimeTools: spec.runtimeTools ?? "none",
        sources: [said.source],
      };
      const meta = spec.meta ?? o.meta;
      const tuning = spec.context ?? o.context;
      const parts = await d.open(
        {
          agent: o.id,
          conversation,
          runtime,
          ...(meta ? { meta } : {}),
          turn: late.turn,
          focus: late.focus,
          poke: late.poke,
          background: late.background,
          ...(spec.chat ? { chat: spec.chat } : {}),
          ...(o.inboxTools === undefined ? {} : { inboxTools: o.inboxTools }),
          ...(o.inboxText ? { inboxText: o.inboxText } : {}),
          ...(o.answered ? { answered: o.answered } : {}),
          ...(o.files ? { files: o.files } : {}),
          ...(o.recall === undefined ? {} : { recall: o.recall }),
          ...(o.trace === undefined ? {} : { trace: o.trace }),
          ...(o.receipts === undefined ? {} : { receipts: o.receipts }),
          ...(o.toolPolicies ? { toolPolicies: o.toolPolicies } : {}),
          ...(tuning ? { context: tuning } : {}),
          contextStore:
            contextStoreOf(o, conversation) ??
            kept(contexts, conversation, memoryContextStore),
        },
        share,
        watch,
      );
      undo.push(async () => {
        parts.stop();
        await parts.close();
      });
      const driven = driveRun({
        options: o,
        conversation,
        late,
        run,
        inbox: view,
        parts: {
          ...parts,
          source: {
            async commit(c) {
              const shown = await parts.source.commit(c);
              await said.commit();
              return shown;
            },
          },
        },
        agent: d.parts,
        words: d.words,
        chat: spec.chat,
        approve: itsApprove,
        counts: countsOf(run, conversation),
        store: ownTurns(
          rows
            ? kvRunStore(rows.kv, rows.at + keySegment(run))
            : kept(records, run, memoryRunStore),
          { inbox, agent: o.id, run, of },
        ),
      });
      undo.push(() => driven.close());
      const own = ownStreamOf(o.id, run);
      const unlisten = [
        driven.run.on((event) => {
          // Told in its own stream, it is told: there is nobody there to answer.
          if (event.kind === "turn_started" && event.turn.focus.includes(own))
            void inbox.done(o.id, own).catch(d.report);
          agent.live.tell({ kind: "run", run, event });
          heard();
        }),
        inbox.on((e) => {
          if (e.kind !== "appended" || !said.hears(e.entry, e.stream)) return;
          const turn = driven.run.current();
          if (turn?.state !== "active" || !turn.focus.includes(e.stream.id))
            return;
          void said
            .notice(e.stream.id, (text) => parts.driver.steer(text))
            .catch(d.report);
        }),
      ];
      undo.push(() => {
        for (const off of unlisten) off();
      });
      await driven.run.start();
      return {
        conversation,
        unlimited: runtime.carries?.tools !== true,
        api: {
          id: run,
          conversation,
          run: driven.run,
          engine: parts.engine,
          tools: parts.tools,
          domains: parts.domains,
        },
        driven,
        activity: () => ({
          ...driven.run.activity(),
          calls: parts.calls.activity(),
        }),
        busy: () => applying > 0,
        turn: late.turn,
        stop: late.stop,
        poke: late.poke,
        pause: driven.run.pause,
        async call(name, input) {
          try {
            return await parts.call(name, input);
          } finally {
            heard();
          }
        },
        async apply(held, how) {
          applying++;
          try {
            await parts.applyHeld(held, how);
          } finally {
            applying--;
            heard();
          }
        },
        async asked() {
          const next = await specOf(run);
          if (next && same(spec, next)) {
            now = spec;
            return "same";
          }
          now = next;
          return next ? "changed" : "gone";
        },
        async close(options) {
          for (const off of unlisten) off();
          await driven.close(options);
          parts.stop();
          await parts.close();
          agent.dropMounts(run);
          agent.followMounts();
        },
      };
    } catch (e) {
      for (const f of undo.reverse())
        await Promise.resolve()
          .then(f)
          .catch(() => undefined);
      throw e;
    }
  }

  async function wanted(): Promise<Wanted[]> {
    const out: Wanted[] = [];
    for (const it of await inbox.list(o.id)) {
      if (it.unread === 0) continue;
      const st = await inbox.stream(it.stream);
      const run = st && of(st);
      if (run === null || run === undefined) continue;
      const cls = classify(it);
      if (cls !== "never" && cls !== "parked")
        out.push({ run, stream: it.stream, seq: it.seq });
    }
    return out;
  }

  const keeper = keepRuns<Opened>({
    max: runs.max ?? kitDefaults.runs.max,
    idleMs: runs.idleMs ?? kitDefaults.runs.idleMs,
    retryMs: kitDefaults.runs.retryMs,
    retryMaxMs: kitDefaults.runs.retryMaxMs,
    workMs: kitDefaults.runs.workMs,
    sweepMs: o.run?.tickMs ?? kitDefaults.runs.lookMs,
    now: () => (o.now?.() ?? new Date()).getTime(),
    wanted,
    open,
    tell: (run, event) => agent.live.tell({ kind: "run", run, event }),
    report: d.report,
  });

  return {
    approve,
    async apply(run, held, how) {
      await ready;
      // Its own stream was there when it was held, and goes when the run is forgotten.
      const known = async () =>
        (await inbox.stream(ownStreamOf(o.id, run))) !== null;
      if (!(await known())) return gone(held, how);
      let r: Opened;
      try {
        r = await keeper.opened(run, { through: true });
      } catch (e) {
        if (e instanceof UnknownRun) return gone(held, how);
        throw e;
      }
      if (!(await known())) return gone(held, how);
      await r.apply(held, how);
    },
    turns: () =>
      keeper.open().flatMap((r) => {
        const t = r.turn();
        return t ? [t] : [];
      }),
    open: () => keeper.open().map((r) => r.api),
    openRun: async (run) => (await keeper.opened(run)).api,
    call: async (run, name, input) =>
      (await keeper.opened(run)).call(name, input),
    async changed() {
      specs.clear();
      await keeper.changed();
    },
    async forget(run) {
      // One that was not open here: its conversation may be of the host's naming.
      const spec = specs.get(run) ?? (await specOf(run).catch(() => null));
      const conversation = conversationOf(run, spec ?? undefined);
      await keeper.forget(run, async () => {
        const own = ownStreamOf(o.id, run);
        await given?.withdraw?.(own);
        await rows?.kv.put(rows.at + keySegment(run), undefined);
        if (o.store) {
          const at = `ctx/${keySegment(conversation)}/`;
          for (const { key } of await o.store.list(at))
            await o.store.put(key, undefined);
        }
        records.delete(run);
        contexts.delete(conversation);
        await eraseKv(
          o,
          [
            "receipts",
            "told",
            ...agent.given.flatMap((g) => [
              keySegment(g.by),
              `${keySegment(g.by)}/spaces`,
            ]),
          ].map((name) => `${kvAt(run)}/${name}`),
        );
        specs.delete(run);
        if (await inbox.stream(own)) await inbox.removeStream(own);
      });
    },
    poke() {
      for (const r of keeper.open()) r.poke();
      void keeper.sweep();
    },
    states: keeper.states,
    asked: (request) =>
      keeper.open().find((r) => r.driven.asks(request))?.driven,
    cancel(work, how, main) {
      if (lists(main.activity(), work)) return undefined;
      return keeper
        .open()
        .find((r) => lists(r.activity(), work))
        ?.api.run.cancel(work, how);
    },
    async recount() {
      for (const { key, value } of (await rows?.kv.list(rows.at)) ?? []) {
        const name = key.slice(rows?.at.length);
        // Below a run's name is what else is kept for it.
        if (name.includes("/")) continue;
        const run = segmentName(name);
        const rec = value as RunRecord;
        d.counts.used(conversationOf(run, undefined), rec.wake);
        if (rec.turn || rec.next || rec.owed) left.push(run);
      }
    },
    start() {
      started();
      offs.push(
        inbox.on((e) => {
          if (e.kind !== "appended" || !e.behind.includes(o.id)) return;
          const run = of(e.stream);
          // An open one hears of it by itself.
          if (typeof run === "string" && !keeper.get(run)) void keeper.sweep();
        }),
      );
      for (const run of left) void keeper.opened(run).catch(() => undefined);
      left = [];
      void keeper.sweep();
    },
    async close(options) {
      for (const off of offs.splice(0)) off();
      await keeper.close(options);
    },
  };
}
