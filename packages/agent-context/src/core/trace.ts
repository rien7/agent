/**
 * Trace: what the agent did, recorded from the runtime's events as they
 * happen. It holds the latest todo list (`plan.ts`), the last actions (tool
 * calls, failed ones marked) and the agent's last words of each turn. The
 * trace sources turn it into opening blocks, so a new session sees where its
 * predecessor was without anyone writing a handoff. It also keeps which files
 * the calls were about, for what depends on them, and every call of the turn
 * being worked on (`turn`), for a session that has to go on with it.
 *
 * Only the root agent's events belong here; sub-agents are their own.
 * Every function returns a new trace; it is plain JSON.
 *
 * Pure: no IO.
 */

import type { PlanStep } from "./plan.ts";
import { parsePlanCall } from "./plan.ts";

export interface TraceAction {
  at: string;
  session: string;
  tool: string;
  /** One line about the call (its command, path, query…), when the input says. */
  detail?: string;
  failed?: true;
}

/** A call of the turn being worked on. */
export interface TraceCall {
  callId: string;
  at: string;
  session: string;
  tool: string;
  /** As an action's; for an input with none of the known fields, the start of it. */
  detail?: string;
  /** `started`: not seen to end, so it may have taken effect. */
  state: "started" | "done" | "failed";
}

/** What the turn of one message did, in whichever sessions it ran. */
export interface TraceTurn {
  /** The message's id. */
  id: string;
  /** In order, at most TRACE_CALLS. */
  calls: TraceCall[];
  /** Calls past those: not listed. */
  more?: number;
  /** Its end was seen: what comes next is not its own. */
  ended?: true;
  /** Calls may be missing: a process ended before it stored them, or there were some after the end. */
  partial?: true;
}

export interface TraceNote {
  at: string;
  session: string;
  /** The agent's text after its last tool call of a turn. */
  text: string;
}

export interface Trace {
  conversation: string;
  /** The session now recording. */
  session: string;
  plan: { steps: PlanStep[]; at: string; session: string } | null;
  actions: TraceAction[];
  notes: TraceNote[];
  /** What calls that did not fail named as `path` or `file_path`: each once, the latest last. Absent: none yet. */
  paths?: string[];
  /** The turn being worked on, or the last one. Absent: none was sent since this is kept. */
  turn?: TraceTurn;
  /** Calls started and not ended: id → call. */
  open: Record<string, { at: string; tool: string; input?: string }>;
  /** Text of the current turn since its last tool call. */
  text: string;
}

export type TraceEvent =
  | {
      kind: "tool_started";
      at: string;
      callId: string;
      tool: string;
      input?: string;
    }
  /** The complete input, replacing what the start said. */
  | { kind: "tool_input"; at: string; callId: string; input: string }
  | { kind: "tool_ended"; at: string; callId: string; failed: boolean }
  | { kind: "text"; at: string; text: string }
  | { kind: "turn_ended"; at: string }
  /** A plan the runtime reported outside a tool call. */
  | { kind: "plan"; at: string; steps: PlanStep[] };

export const TRACE_ACTIONS = 60;
export const TRACE_NOTES = 4;
export const TRACE_PATHS = 200;
export const TRACE_CALLS = 500;
const PATH_CHARS = 1024;
const DETAIL_CHARS = 120;

export function openTrace(conversation: string, session: string): Trace {
  return {
    conversation,
    session,
    plan: null,
    actions: [],
    notes: [],
    open: {},
    text: "",
  };
}

/** A new session took over the conversation: what is in flight is gone, the record stays. */
export function traceSession(trace: Trace, session: string): Trace {
  return trace.session === session
    ? trace
    : { ...trace, session, open: {}, text: "" };
}

/**
 * A message is about to be sent: what happens from here is its turn's. Sent
 * again (`again`), the turn keeps the calls it made before; when they are not
 * here, it is known to miss them.
 */
export function traceTurn(trace: Trace, id: string, again: boolean): Trace {
  if (trace.turn?.id !== id)
    return {
      ...trace,
      turn: { id, calls: [], ...(again ? { partial: true as const } : {}) },
    };
  const { ended: _, ...turn } = trace.turn;
  return { ...trace, turn };
}

/**
 * A trace read back from the store. A turn whose end it does not have was cut
 * off, and the last of its calls may not have been stored.
 */
export function traceRead(trace: Trace): Trace {
  return trace.turn && !trace.turn.ended
    ? { ...trace, turn: { ...trace.turn, partial: true } }
    : trace;
}

export function applyTrace(trace: Trace, event: TraceEvent): Trace {
  const turn = trace.turn && turnWith(trace.turn, trace.session, event);
  return applied(turn ? { ...trace, turn } : trace, event);
}

function turnWith(t: TraceTurn, session: string, event: TraceEvent): TraceTurn {
  // A call after the end: it was the end of something else, or it is not this
  // turn's. Either way the list cannot be relied on.
  if (t.ended)
    return event.kind === "tool_started" ? { ...t, partial: true } : t;
  const change = (id: string, to: (c: TraceCall) => TraceCall): TraceTurn => ({
    ...t,
    calls: t.calls.map((c) =>
      c.callId === id && c.session === session && c.state === "started"
        ? to(c)
        : c,
    ),
  });
  switch (event.kind) {
    case "tool_started": {
      if (t.calls.length >= TRACE_CALLS)
        return { ...t, more: (t.more ?? 0) + 1 };
      const call: TraceCall = {
        callId: event.callId,
        at: event.at,
        session,
        tool: event.tool,
        state: "started",
      };
      return { ...t, calls: [...t.calls, withDetail(call, event.input)] };
    }
    case "tool_input":
      return change(event.callId, (c) => withDetail(c, event.input));
    case "tool_ended":
      return change(event.callId, (c) => ({
        ...c,
        state: event.failed ? "failed" : "done",
      }));
    case "turn_ended":
      return { ...t, ended: true };
    default:
      return t;
  }
}

const withDetail = (c: TraceCall, input: string | undefined): TraceCall => {
  const detail = detailOf(input) ?? oneLine(compact(input ?? ""));
  return detail && detail !== "{}" ? { ...c, detail } : c;
};

function applied(trace: Trace, event: TraceEvent): Trace {
  switch (event.kind) {
    case "tool_started": {
      const call = {
        at: event.at,
        tool: event.tool,
        ...(event.input === undefined ? {} : { input: event.input }),
      };
      return withPlan(
        { ...trace, open: { ...trace.open, [event.callId]: call }, text: "" },
        event.tool,
        event.input,
        event.at,
      );
    }
    case "tool_input": {
      const call = trace.open[event.callId];
      if (!call) return trace;
      return withPlan(
        {
          ...trace,
          open: {
            ...trace.open,
            [event.callId]: { ...call, input: event.input },
          },
        },
        call.tool,
        event.input,
        event.at,
      );
    }
    case "tool_ended": {
      const call = trace.open[event.callId];
      if (!call) return trace;
      const { [event.callId]: _, ...open } = trace.open;
      const detail = detailOf(call.input);
      const action: TraceAction = {
        at: call.at,
        session: trace.session,
        tool: call.tool,
        ...(detail ? { detail } : {}),
        ...(event.failed ? { failed: true as const } : {}),
      };
      return {
        ...trace,
        open,
        actions: [...trace.actions, action].slice(-TRACE_ACTIONS),
        ...(event.failed ? {} : withPaths(trace.paths, pathsOf(call.input))),
      };
    }
    case "text":
      return { ...trace, text: trace.text + event.text };
    case "turn_ended": {
      const text = trace.text.trim();
      const notes = text
        ? [
            ...trace.notes,
            { at: event.at, session: trace.session, text },
          ].slice(-TRACE_NOTES)
        : trace.notes;
      return { ...trace, notes, text: "" };
    }
    case "plan":
      return {
        ...trace,
        plan: { steps: event.steps, at: event.at, session: trace.session },
      };
  }
}

function withPlan(
  trace: Trace,
  tool: string,
  input: string | undefined,
  at: string,
): Trace {
  const steps = parsePlanCall(tool, input);
  return steps
    ? { ...trace, plan: { steps, at, session: trace.session } }
    : trace;
}

function withPaths(had: string[] | undefined, more: readonly string[]) {
  return more.length === 0
    ? {}
    : {
        paths: [
          ...(had ?? []).filter((p) => !more.includes(p)),
          ...new Set(more),
        ].slice(-TRACE_PATHS),
      };
}

const PATH_KEYS = ["file_path", "path"];

/** The files a call's input names. */
function pathsOf(input: string | undefined): string[] {
  let json: unknown;
  try {
    json = JSON.parse(input ?? "null");
  } catch {
    return [];
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) return [];
  const r = json as Record<string, unknown>;
  return PATH_KEYS.flatMap((k) => r[k]).filter(
    (p): p is string =>
      typeof p === "string" &&
      p.trim() !== "" &&
      p.length <= PATH_CHARS &&
      !p.includes("\n"),
  );
}

const DETAIL_KEYS = [
  "command",
  "cmd",
  "file_path",
  "path",
  "pattern",
  "query",
  "url",
  "description",
];

function detailOf(input: string | undefined): string | undefined {
  if (input === undefined) return undefined;
  let line: string | undefined;
  try {
    const json = JSON.parse(input) as unknown;
    if (json && typeof json === "object" && !Array.isArray(json)) {
      const r = json as Record<string, unknown>;
      for (const k of DETAIL_KEYS) {
        const v = r[k];
        if (typeof v === "string" && v.trim()) {
          line = v;
          break;
        }
        if (Array.isArray(v) && v.every((x) => typeof x === "string")) {
          line = v.join(" ");
          break;
        }
      }
    } else if (typeof json === "string") line = json;
  } catch {
    line = input;
  }
  return line ? oneLine(line) : undefined;
}

/** JSON on one line; anything else as it is. */
function compact(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text));
  } catch {
    return text;
  }
}

/** The first line of a text, cut. */
function oneLine(text: string): string | undefined {
  const first = text.trim().split("\n")[0] ?? "";
  return first.length > DETAIL_CHARS
    ? `${first.slice(0, DETAIL_CHARS - 1)}…`
    : first || undefined;
}
