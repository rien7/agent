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

import type { BridgeLink } from "@rien7/agent-inbox/bridges";
import type {
  Cancellable,
  CancelOptions,
  RunActivity,
  RunEvent,
  RunWork,
} from "@rien7/agent-run";
import type { ErrorCode } from "@rien7/agent-tools";
import type { PluginActivity } from "./plugin-status.ts";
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

/** One agent now, as plain data: its main run's, and what the agent has once. */
export interface Activity extends RunActivity, PartsActivity {
  agent: string;
  conversation: string;
  /** Its other runs (`AgentOptions.runs`) that are not closed; absent: it can have none. */
  runs?: RunState[];
}

/** One of an agent's runs beside the main one. */
export interface RunState {
  run: string;
  /**
   * - `opening`, `open`, `closing`.
   * - `waiting`: something came for it, as many as may be are open, and none
   *   of them is idle. What came stays unread.
   * - `failed`: it could not be opened (`error`), and is tried again at
   *   `retryAt`; without one, when something new comes for it.
   */
  state: "opening" | "open" | "closing" | "waiting" | "failed";
  since: number;
  conversation?: string;
  error?: string;
  retryAt?: number;
  /** It is to have less of the runtime's own tools than all (`RunSpec.runtimeTools`), and its adapter cannot limit them: it has all. */
  runtimeTools?: "unlimited";
  /** What it does, once it is open. */
  activity?: RunActivity & Pick<PartsActivity, "calls">;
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

/**
 * Something the host gave does less than it could, and why; no change to what
 * `activity()` has. Once for each agent and `code`.
 * - `approve_only_for`: a hold is limited (`onlyFor`), and `approve` does not
 *   say that it keeps such grants apart (`Approve.knowsOnlyFor`), so it is
 *   asked every time.
 */
export interface ApproveWarning {
  kind: "warn";
  code: "approve_only_for";
  /** For who reads a log. */
  text: string;
}

/** Something about one of its other runs (`AgentOptions.runs`): that it stands otherwise now (`Activity.runs` has it already), or an event of that run's own. */
export interface RunsActivity {
  kind: "run";
  run: string;
  event: RunLife | RunEvent | ToolActivity;
}

export type RunLife =
  | { kind: "opening" | "closing" | "waiting" }
  /** `runtimeTools`: as in `RunState`. */
  | { kind: "open"; conversation: string; runtimeTools?: "unlimited" }
  | { kind: "closed" }
  | { kind: "failed"; error: string; retryAt?: number };

export type PartsEvent =
  | RunsActivity
  /** `runs.of` or `runs.spec` gave no answer, or one could not be taken. */
  | Extract<RunEvent, { kind: "error" }>
  | ToolActivity
  | WorkActivity
  | WorkerActivity
  | PluginActivity
  | ApproveWarning;

/** One of its bridges stands otherwise with its platform; `Agent.links()` has it already. */
export interface LinkActivity {
  kind: "bridge";
  link: BridgeLink;
}

/** All an agent's listener hears: its run's events, and what goes on beside it. */
export type AgentEvent = RunEvent | PartsEvent | LinkActivity;
