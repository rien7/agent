/**
 * What an agent is doing now (`Agent.activity()`), and each change to it
 * (`Agent.on`): its run, its tool calls, its plugins' work and the agents it
 * spawned, a crew's workers among them. Facts only: what is the case, and
 * since when. What to call it and what to make of it is the host's.
 *
 * The two agree: a listener that hears of a change finds it in the snapshot
 * already. A host keeps no state of its own; it asks again on each event.
 *
 * What is listed as `cancellable`, the host can cancel (`Agent.cancel`).
 */

import type { TraceEvent } from "@rien7/agent-context/core";
import type { BridgeLink } from "@rien7/agent-inbox/bridges";
import type {
  Cancellable,
  CancelOptions,
  CancelOutcome,
  RunActivity,
  RunEvent,
  RunWork,
} from "@rien7/agent-run";
import type { AskAnswer, ErrorCode, ToolEvent } from "@rien7/agent-tools";
import type { Agent } from "./agent.ts";
import {
  LoginError,
  type LoginOptions,
  type LoginStart,
  type PartRef,
  type PluginActivity,
  type PluginWatch,
  type ReconnectOutcome,
  ServerFetchError,
  type TrustOptions,
  watchPlugins,
} from "./plugin-status.ts";
import { hostsName } from "./telemetry.ts";
import { TrustError, type TrustSubject } from "./trust.ts";
import type { CancelWork, WorkFacts } from "./types.ts";

/** A tool call in flight. Times are epoch milliseconds. */
export interface ToolCall {
  id: string;
  /**
   * The call it was made in. Also the runtime's own record of this call,
   * when the runtime calls a kit tool under a name and an id of its own (an
   * MCP host tool) and only one open call can be it.
   */
  parent?: string;
  tool: string;
  /** The tool's own title, if it has one. */
  title?: string;
  /** `kit`: on the kit's call path; `runtime`: the runtime's own, as it reports it. */
  origin: "kit" | "runtime";
  /** The stream of the scope it was made in (`TurnScope.stream`: the turn's own, not what its input names). Absent for the runtime's own. */
  stream?: string;
  startedAt: number;
  /** A policy held it, and `approve` was asked then and has not said yet. */
  askedAt?: number;
}

/** Work of a plugin's that goes on beside turns (`PluginContext.work`): an async tool's job, a crew's task. */
export interface Work extends WorkFacts, Cancellable {
  /** The plugin's id for it. */
  id: string;
  /** The plugin. */
  plugin: string;
  startedAt: number;
}

/** A plugin's work to cancel: as it is listed, or only what names it. */
export type PluginWork = Pick<Work, "plugin" | "id">;

/** What `Agent.cancel` takes: an item of `work`, `background` or `tasks` as it is listed, or only what names it. */
export type AnyWork = PluginWork | RunWork;

export interface AgentCancelOptions extends CancelOptions {
  /** Whose work it is, when it is listed under one of `workers`: that agent's id. */
  agent?: string;
}

/** What an agent does outside its run. */
export interface PartsActivity {
  calls: ToolCall[];
  work: Work[];
  /** The agents it spawned that are not closed. */
  workers: Activity[];
}

/** One agent now, as plain data. */
export interface Activity extends RunActivity, PartsActivity {
  agent: string;
  conversation: string;
}

/** `started` is said again when the kit takes over a call the runtime told of first (one id). */
export type ToolActivity = { kind: "tool"; at: number; call: ToolCall } & (
  | { state: "started" | "asked" }
  /** What `approve` said; absent: it failed. */
  | { state: "answered"; answer?: "allow" | "deny" | "pending" }
  /** `failed`: as the runtime says of its own. Absent: the turn ended, and the runtime never said. */
  | { state: "ended"; outcome?: "ok" | "failed" | ErrorCode }
);

export interface WorkActivity {
  kind: "work";
  state: "started" | "changed" | "ended";
  work: Work;
}

/** Something about an agent it spawned: opened, closed, or any event of that agent's own. */
export interface WorkerActivity {
  kind: "worker";
  /** The spawned agent's id. */
  agent: string;
  event: { kind: "opened" } | { kind: "closed" } | AgentEvent;
}

export type PartsEvent =
  | ToolActivity
  | WorkActivity
  | WorkerActivity
  | PluginActivity;

/** One of its bridges stands otherwise with its platform; `Agent.links()` has it already. */
export interface LinkActivity {
  kind: "bridge";
  link: BridgeLink;
}

/** All an agent's listener hears: its run's events, and what goes on beside it. */
export type AgentEvent = RunEvent | PartsEvent | LinkActivity;

/** The tool calls of one conversation. */
export interface CallsWatch {
  activity(): ToolCall[];
  has(call: string): boolean;
  /** A call on the kit's path. */
  tool(e: ToolEvent, stream?: string): void;
  /** `approve` is being asked about a call; returns what to say its answer to. */
  asking(call: string): (answer?: AskAnswer) => void;
  /** The runtime's own record. */
  recorded(e: TraceEvent): void;
  /** The turn ended: the runtime's calls with it. */
  turnEnded(): void;
  close(): void;
}

/** What an agent has once, however many conversations it is in. */
export interface PartsWatch {
  activity(): Omit<PartsActivity, "calls">;
  on(listener: (e: PartsEvent) => void): () => void;
  /** Tell the listeners. */
  tell(e: PartsEvent): void;
  work(
    plugin: string,
    id: string,
    facts: WorkFacts | null,
    cancel?: CancelWork,
  ): void;
  /** Cancel a plugin's work. */
  cancel(work: PluginWork, options?: CancelOptions): Promise<CancelOutcome>;
  /** Cancel work of an agent it spawned, or one that agent spawned. */
  cancelIn(
    agent: string,
    work: AnyWork,
    options?: CancelOptions,
  ): Promise<CancelOutcome>;
  /** Have a part of an agent it spawned, or one that agent spawned, connected to now. */
  reconnectIn(agent: string, part: PartRef): Promise<ReconnectOutcome>;
  /** A login to a part of such an agent: begun, completed (by its `state`), undone. */
  loginIn(
    agent: string,
    part: PartRef,
    options?: LoginOptions,
  ): Promise<LoginStart>;
  completeLoginIn(state: string, given: string): Promise<void>;
  logoutIn(agent: string, part: PartRef): Promise<void>;
  /** A request to the server of a part of such an agent. */
  fetchIn(
    agent: string,
    part: PartRef,
    url: string | URL,
    init?: RequestInit,
  ): Promise<Response>;
  /** What a part of such an agent would run, and a person's approval of it. */
  trustSubjectIn(agent: string, part: PartRef): Promise<TrustSubject>;
  trustIn(agent: string, part: PartRef, options: TrustOptions): Promise<void>;
  untrustIn(agent: string, part: PartRef): Promise<void>;
  /** An agent was spawned; what is returned is it, and its closing is noticed. */
  spawned(agent: Agent): Agent;
  /** The installed plugins and their parts. */
  plugins: PluginWatch;
  close(): void;
}

export function watchCalls(
  now: () => number,
  emit: (e: ToolActivity) => void,
): CallsWatch {
  const calls = new Map<string, ToolCall>();

  /** The one open call of the runtime's that a kit call can be, by name. */
  function servedFor(tool: string): string | undefined {
    const taken = new Set([...calls.values()].map((c) => c.parent));
    const could = [...calls.values()].filter(
      (c) =>
        c.origin === "runtime" && !taken.has(c.id) && hostsName(c.tool, tool),
    );
    return could.length === 1 ? could[0]?.id : undefined;
  }

  function begin(call: ToolCall) {
    calls.set(call.id, call);
    emit({
      kind: "tool",
      state: "started",
      at: call.startedAt,
      call: { ...call },
    });
  }

  function end(
    call: ToolCall,
    at: number,
    outcome?: "ok" | "failed" | ErrorCode,
  ) {
    calls.delete(call.id);
    emit({
      kind: "tool",
      state: "ended",
      at,
      call: { ...call },
      ...(outcome === undefined ? {} : { outcome }),
    });
  }

  const endRuntime = (at: number) => {
    for (const c of [...calls.values()]) if (c.origin === "runtime") end(c, at);
  };

  return {
    activity: () => [...calls.values()].map((c) => ({ ...c })),
    has: (id) => calls.has(id),

    tool(e, stream) {
      const had = calls.get(e.id);
      if (e.kind === "ended") {
        if (had) end(had, e.at, e.outcome);
        return;
      }
      const parent = e.parent ?? (had ? undefined : servedFor(e.tool));
      begin({
        id: e.id,
        ...(parent === undefined ? {} : { parent }),
        tool: e.tool,
        ...(e.title === undefined ? {} : { title: e.title }),
        origin: "kit",
        ...(stream === undefined ? {} : { stream }),
        startedAt: had?.startedAt ?? e.at,
      });
    },

    asking(id) {
      const call = calls.get(id);
      if (!call) return () => undefined;
      call.askedAt = now();
      emit({ kind: "tool", state: "asked", at: now(), call: { ...call } });
      return (answer) => {
        delete call.askedAt;
        if (calls.get(id) !== call) return;
        emit({
          kind: "tool",
          state: "answered",
          at: now(),
          call: { ...call },
          ...(answer === undefined
            ? {}
            : { answer: typeof answer === "string" ? answer : "pending" }),
        });
      };
    },

    recorded(e) {
      const at = Date.parse(e.at) || now();
      if (e.kind === "tool_started") {
        if (calls.has(e.callId)) return;
        begin({
          id: e.callId,
          tool: e.tool,
          origin: "runtime",
          startedAt: at,
        });
      } else if (e.kind === "tool_ended") {
        const c = calls.get(e.callId);
        if (c?.origin === "runtime") end(c, at, e.failed ? "failed" : "ok");
      } else if (e.kind === "turn_ended") endRuntime(at);
    },

    turnEnded: () => endRuntime(now()),

    close: () => calls.clear(),
  };
}

const workKey = (plugin: string, id: string) => JSON.stringify([plugin, id]);

/** Work the kit lists, and what it needs to cancel it. */
interface Listed {
  work: Work;
  facts: WorkFacts;
  cancel?: CancelWork | undefined;
  stopping?: boolean;
}

export function watchParts(now: () => number): PartsWatch {
  const listeners = new Set<(e: PartsEvent) => void>();
  const works = new Map<string, Listed>();
  /** Work that ended lately, so a cancel that comes late is told so. */
  const over = new Set<string>();
  /** Each with how to stop listening to it. */
  const workers = new Map<Agent, () => void>();

  /** What the first of them that has it says. */
  const found = async <A>(
    f: (w: Agent) => Promise<A>,
    Problem:
      | typeof LoginError
      | typeof TrustError
      | typeof ServerFetchError = LoginError,
  ): Promise<A> => {
    for (const w of [...workers.keys()])
      try {
        return await f(w);
      } catch (e) {
        if (!(e instanceof Problem) || e.reason !== "not_found") throw e;
      }
    throw new Problem("not_found", "no agent has it");
  };
  const hostOnly =
    (
      Problem: typeof LoginError | typeof TrustError | typeof ServerFetchError,
    ) =>
    async (): Promise<never> => {
      throw new Problem(
        "host_only",
        "this is a person's, through the host: use the agent that spawned this one",
      );
    };

  const emit = (e: PartsEvent) => {
    for (const l of [...listeners])
      try {
        l(e);
      } catch {
        // A listener does not change what happens.
      }
  };

  /** Say an item as it is now, if that is news. */
  function tellWork(
    plugin: string,
    id: string,
    item: Omit<Listed, "work"> & { work?: Work },
  ) {
    const key = workKey(plugin, id);
    const had = item.work;
    const work: Work = {
      ...item.facts,
      id,
      plugin,
      startedAt: item.facts.startedAt ?? had?.startedAt ?? now(),
      ...(item.stopping
        ? { stopping: true as const }
        : item.cancel
          ? { cancellable: true as const }
          : {}),
    };
    if (had && JSON.stringify(had) === JSON.stringify(work)) return;
    works.set(key, Object.assign(item, { work }));
    emit({
      kind: "work",
      state: had ? "changed" : "started",
      work: { ...work },
    });
  }

  const plugins = watchPlugins(now, emit);

  return {
    activity: () => ({
      work: [...works.values()].map((w) => ({ ...w.work })),
      workers: [...workers.keys()].map((w) => w.activity()),
    }),

    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    tell: emit,

    plugins,

    work(plugin, id, facts, cancel) {
      const key = workKey(plugin, id);
      const had = works.get(key);
      if (facts === null) {
        if (!had) return;
        works.delete(key);
        over.delete(key);
        over.add(key);
        if (over.size > 256) over.delete(over.values().next().value as string);
        emit({ kind: "work", state: "ended", work: { ...had.work } });
        return;
      }
      tellWork(plugin, id, Object.assign(had ?? {}, { facts, cancel }));
    },

    async cancel({ plugin, id }, { by, reason } = {}) {
      const key = workKey(plugin, id);
      const item = works.get(key);
      if (!item) return over.has(key) ? "already_over" : "not_found";
      if (item.stopping) return "already_over";
      if (!item.cancel) return "not_cancellable";
      const cancel = item.cancel;
      // From here on it is this one's: a second cancel finds it stopping.
      item.stopping = true;
      tellWork(plugin, id, item);
      try {
        const did = await cancel({
          ...(by === undefined ? {} : { by }),
          ...(reason === undefined ? {} : { reason }),
        });
        return did ? "cancelled" : "already_over";
      } catch (e) {
        item.stopping = false;
        if (works.get(key) === item) tellWork(plugin, id, item);
        throw e;
      }
    },

    async cancelIn(agent, work, options) {
      for (const w of [...workers.keys()]) {
        if (w.id === agent) return w.cancel(work, options);
        const deeper = await w.cancel(work, { ...options, agent });
        if (deeper !== "not_found") return deeper;
      }
      return "not_found";
    },

    async reconnectIn(agent, part) {
      for (const w of [...workers.keys()]) {
        const r = await w.reconnect(part, { agent });
        if (r !== "not_found") return r;
      }
      return "not_found";
    },

    loginIn: (agent, part, options) =>
      found((w) => w.login(part, { ...options, agent })),
    completeLoginIn: (state, given) =>
      found((w) => w.completeLogin(state, given)),
    logoutIn: (agent, part) => found((w) => w.logout(part, { agent })),
    fetchIn: (agent, part, url, init) =>
      found((w) => w.serverFetch(part, { agent })(url, init), ServerFetchError),
    trustSubjectIn: (agent, part) =>
      found((w) => w.trustSubject(part, { agent }), TrustError),
    trustIn: (agent, part, options) =>
      found((w) => w.trust(part, options, { agent }), TrustError),
    untrustIn: (agent, part) =>
      found((w) => w.untrust(part, { agent }), TrustError),

    spawned(agent) {
      const tell = (event: WorkerActivity["event"]) =>
        emit({ kind: "worker", agent: agent.id, event });
      const off = agent.on(tell);
      workers.set(agent, off);
      tell({ kind: "opened" });
      return {
        ...agent,
        // What spawned it is a plugin, which its tools may drive.
        login: hostOnly(LoginError),
        completeLogin: hostOnly(LoginError),
        logout: hostOnly(LoginError),
        serverFetch: () => hostOnly(ServerFetchError),
        trustSubject: hostOnly(TrustError),
        trust: hostOnly(TrustError),
        untrust: hostOnly(TrustError),
        async close(options) {
          try {
            await agent.close(options);
          } finally {
            off();
            if (workers.delete(agent)) tell({ kind: "closed" });
          }
        },
      };
    },

    close() {
      works.clear();
      over.clear();
      for (const off of workers.values()) off();
      workers.clear();
      listeners.clear();
    },
  };
}
