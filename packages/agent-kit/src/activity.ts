/**
 * What an agent is doing now (`Agent.activity()`), and each change to it
 * (`Agent.on`): its run, its tool calls, its plugins' work and the agents it
 * spawned, a crew's workers among them. Facts only: what is the case, and
 * since when. What to call it and what to make of it is the host's.
 *
 * The two agree: a listener that hears of a change finds it in the snapshot
 * already. A host keeps no state of its own; it asks again on each event.
 */

import type { TraceEvent } from "@rien7/agent-context/core";
import type { RunActivity, RunEvent } from "@rien7/agent-run";
import type { AskAnswer, ErrorCode, ToolEvent } from "@rien7/agent-tools";
import type { Agent } from "./agent.ts";
import { hostsName } from "./telemetry.ts";
import type { WorkFacts } from "./types.ts";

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
  startedAt: number;
  /** A policy held it, and `approve` was asked then and has not said yet. */
  askedAt?: number;
}

/** Work of a plugin's that goes on beside turns (`PluginContext.work`): an async tool's job, a crew's task. */
export interface Work extends WorkFacts {
  /** The plugin's id for it. */
  id: string;
  /** The plugin. */
  plugin: string;
  startedAt: number;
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

export type PartsEvent = ToolActivity | WorkActivity | WorkerActivity;

/** All an agent's listener hears: its run's events, and what goes on beside it. */
export type AgentEvent = RunEvent | PartsEvent;

export interface PartsWatch {
  activity(): PartsActivity;
  on(listener: (e: PartsEvent) => void): () => void;
  /** A call on the kit's path. */
  tool(e: ToolEvent): void;
  /** `approve` is being asked about a call; returns what to say its answer to. */
  asking(call: string): (answer?: AskAnswer) => void;
  /** The runtime's own record. */
  recorded(e: TraceEvent): void;
  /** The turn ended: the runtime's calls with it. */
  turnEnded(): void;
  work(plugin: string, id: string, facts: WorkFacts | null): void;
  /** An agent was spawned; what is returned is it, and its closing is noticed. */
  spawned(agent: Agent): Agent;
  close(): void;
}

export function watchParts(now: () => number): PartsWatch {
  const listeners = new Set<(e: PartsEvent) => void>();
  const calls = new Map<string, ToolCall>();
  const works = new Map<string, Work>();
  /** Each with how to stop listening to it. */
  const workers = new Map<Agent, () => void>();

  const emit = (e: PartsEvent) => {
    for (const l of [...listeners])
      try {
        l(e);
      } catch {
        // A listener does not change what happens.
      }
  };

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
    activity: () => ({
      calls: [...calls.values()].map((c) => ({ ...c })),
      work: [...works.values()].map((w) => ({ ...w })),
      workers: [...workers.keys()].map((w) => w.activity()),
    }),

    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    tool(e) {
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

    work(plugin, id, facts) {
      const key = JSON.stringify([plugin, id]);
      const had = works.get(key);
      if (facts === null) {
        if (!had) return;
        works.delete(key);
        emit({ kind: "work", state: "ended", work: { ...had } });
        return;
      }
      const work: Work = {
        ...facts,
        id,
        plugin,
        startedAt: facts.startedAt ?? had?.startedAt ?? now(),
      };
      if (had && JSON.stringify(had) === JSON.stringify(work)) return;
      works.set(key, work);
      emit({
        kind: "work",
        state: had ? "changed" : "started",
        work: { ...work },
      });
    },

    spawned(agent) {
      const tell = (event: WorkerActivity["event"]) =>
        emit({ kind: "worker", agent: agent.id, event });
      const off = agent.on(tell);
      workers.set(agent, off);
      tell({ kind: "opened" });
      return {
        ...agent,
        async close() {
          try {
            await agent.close();
          } finally {
            off();
            if (workers.delete(agent)) tell({ kind: "closed" });
          }
        },
      };
    },

    close() {
      calls.clear();
      works.clear();
      for (const off of workers.values()) off();
      workers.clear();
      listeners.clear();
    },
  };
}
