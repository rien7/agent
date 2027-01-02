/**
 * The kit's telemetry: one agent's events (its run, its tool calls, its
 * context engine, its runtime's model calls, its plugins) as spans and
 * points of a `Telemetry` (`@rien7/agent/telemetry`). Facts only: what
 * happened, never a judgement of it.
 *
 * - A turn is a trace: one `turn` span per send (a resend is another span
 *   in the same trace; a follow-up links to the turn it follows). Context
 *   events of its send, its model calls, its tool calls (nested by
 *   `parent`), notices, approvals and the idle decision after it are in it.
 * - Idle work is a `background` span; what happens in it goes there.
 * - What happens outside both (a tick's recycle, a screening, the tool
 *   surface, an MCP reconnect) is a point in a trace of its own.
 * - The runtime's own tool calls (from the engine's record) are `tool`
 *   spans with `origin: "runtime"`; a kit tool the runtime calls by the
 *   same id is one span, and one it calls under another name (an MCP host
 *   tool) is nested in the runtime's span.
 * - A sub-agent of the runtime's (the driver's `subagent` events) is an
 *   `agent` span in the tool call that started it (else the turn), from
 *   its task's start to its end; its tool calls and words are in it. One
 *   seen without a task ends with the turn.
 * - Each usage report is a `usage` point where it happened (a sub-agent's
 *   that is a session of its own goes in that sub-agent's span): what grew,
 *   not which call it was.
 *
 * Content follows the recorder's level: `none` keeps facts; `masked` adds
 * masked inputs, one-line summaries and notes; `full` adds texts as blobs
 * (what was sent, each block, results, model output). Secrets masked by a
 * tool's schema stay masked at every level; token-shaped strings are taken
 * out by the recorder, of all that is given to it, and nowhere here.
 */

import type { ContextEvent, PackFacts } from "@rien7/agent-context";
import type { BridgeLink } from "@rien7/agent-inbox/bridges";
import type {
  DriverEvent,
  Run,
  RunEvent,
  SubagentEvent,
  Tokens,
  Turn,
} from "@rien7/agent-run";
import {
  type Attrs,
  blobId,
  type SpanRef,
  type SpanStatus,
  spanTypes,
  type Telemetry,
  type Value,
} from "@rien7/agent-telemetry";
import {
  errorShape,
  type Facts,
  maskTokens,
  type ToolEvent,
} from "@rien7/agent-tools";
import { kitDefaults } from "./defaults.ts";
import type { PluginTelemetry, TurnScope } from "./types.ts";

/** One tool as a session carries it (the `tools` point). */
export interface SurfaceTool {
  name: string;
  /** Who gave it: `host`, a plugin's name, `inbox`, `context`, `skills`, `catalog`. */
  from: string;
  /** `always`: carried; `discover`: behind the catalog. */
  exposure: "always" | "discover";
  effect: string;
  /** Characters of its input schema as JSON, and of its description. */
  schemaChars: number;
  descriptionChars: number;
  idempotent?: true;
  external?: true;
  dispatches?: true;
}

export interface AgentWatch {
  readonly on: boolean;
  /** The run, once there is one (a context event before a turn starts waits for it). */
  bind(run: Run): void;
  run(e: RunEvent): void;
  tool(e: ToolEvent, turn: TurnScope | null): void;
  /** The text the runtime read for a call it made (kept at `full`); ends the call's span. */
  output(callId: string, text: string): void;
  /** Whether a call's end waits for `output`. */
  awaitsOutput(): boolean;
  context(e: ContextEvent): void;
  driver(e: DriverEvent): void;
  surface(tools: readonly SurfaceTool[]): void;
  /** A bridge's link: a point when it comes up, goes down or has nothing to connect with, not at each try. */
  link(l: BridgeLink): void;
  plugin(name: string): PluginTelemetry;
  /** The agent is closed: what is still open ends here, as nobody will end it later. */
  close(): void;
}

const tokens = (t: Tokens | undefined, prefix = "tokens"): Attrs =>
  t
    ? {
        [`${prefix}.input`]: t.input,
        [`${prefix}.output`]: t.output,
        ...(t.reasoning === undefined
          ? {}
          : { [`${prefix}.reasoning`]: t.reasoning }),
        ...(t.cacheRead === undefined
          ? {}
          : { [`${prefix}.cacheRead`]: t.cacheRead }),
        ...(t.cacheWrite === undefined
          ? {}
          : { [`${prefix}.cacheWrite`]: t.cacheWrite }),
        // US dollars, not a count of tokens.
        ...(t.cost === undefined
          ? {}
          : { [prefix === "tokens" ? "cost" : `${prefix}.cost`]: t.cost }),
      }
    : {};

/** The identity of an input. Of the masked text, so it tells nothing of a secret in it. */
const hashOf = (input: string) => blobId(maskTokens(input));

/** What a turn that went wrong has in common with others that did: its failure's class and its reason's shape. */
export const turnErrorShape = (end: {
  outcome: string;
  failure?: string;
  reason?: string;
}): string =>
  [end.failure, end.reason ? errorShape(end.reason) : undefined]
    .filter((x) => x)
    .join(": ") || end.outcome;

const agentStatus = (
  status: Extract<SubagentEvent, { kind: "ended" }>["status"],
): SpanStatus =>
  status === "completed" ? "ok" : status === "stopped" ? "aborted" : "error";

/** Sub-agents followed at once; past it the oldest is let go. */
const SUBAGENTS = 200;

const factsOf = (f: Facts | undefined): Attrs => {
  if (!f) return {};
  const out: Record<string, Value> = {};
  for (const [k, v] of Object.entries(f)) out[`facts.${k}`] = v;
  return out;
};

const json = (v: unknown): string => {
  try {
    return JSON.stringify(v) ?? "";
  } catch {
    return "";
  }
};

/** Whether a runtime's name for a tool is the kit's name under a prefix (`mcp__kit__save` for `save`, not `autosave`). */
export const hostsName = (runtime: string, kit: string): boolean =>
  runtime.length > kit.length &&
  runtime.endsWith(kit) &&
  /[^A-Za-z0-9]/.test(runtime.charAt(runtime.length - kit.length - 1));

const turnStatus = (outcome: string): SpanStatus =>
  outcome === "completed"
    ? "ok"
    : outcome === "aborted" || outcome === "stalled"
      ? "aborted"
      : "error";

const toolStatus = (outcome: string): SpanStatus =>
  outcome === "ok" ? "ok" : outcome === "cancelled" ? "aborted" : "error";

/** Records nothing: an agent without telemetry. */
const off: AgentWatch = {
  on: false,
  bind: () => undefined,
  run: () => undefined,
  tool: () => undefined,
  output: () => undefined,
  awaitsOutput: () => false,
  context: () => undefined,
  driver: () => undefined,
  surface: () => undefined,
  link: () => undefined,
  plugin: () => offPlugin,
  close: () => undefined,
};

const offPlugin: PluginTelemetry = {
  content: "none",
  point: () => undefined,
  span: () => ({
    ref: { trace: "", span: "" },
    point: () => undefined,
    end: () => undefined,
  }),
  blob: () => undefined,
};

export function watchAgent(
  telemetry: Telemetry | undefined,
  o: { agent: string; conversation: string; run?: string },
): AgentWatch {
  if (!telemetry) return off;
  const t: Telemetry = telemetry;
  const { agent, conversation } = o;
  const masked = t.content !== "none";
  const full = t.content === "full";
  let run: Run | null = null;

  /** The open turn span: its turn and attempt. */
  let turn: { ref: SpanRef; id: string; attempt: number } | null = null;
  /** The last ended turn's span (late points go there). */
  let last: SpanRef | null = null;
  /** Turn id → its trace and latest span, for resends and follow-ups. */
  const turns = new Map<string, SpanRef>();
  /** Context events of a turn being sent, before it starts. */
  let waiting: ContextEvent[] = [];
  let background: SpanRef | null = null;
  /** Open tool spans by call id. */
  const calls = new Map<
    string,
    {
      ref: SpanRef;
      tool: string;
      origin: "kit" | "runtime";
      input?: string;
      /** A runtime span a kit call took over (the same call id): its kit facts go on the end. */
      took?: Attrs;
    }
  >();
  /** Ended kit calls waiting for their output text. */
  const ending = new Map<string, () => void>();
  /** The runtime's words since its last tool call. */
  let text = "";
  let surfaceSeen = "";
  /** What was last recorded of each bridge. */
  const linked = new Map<string, string>();
  const known = new Map<string, SurfaceTool>();
  /** Sub-agents by name: their span, their words since their last tool call, whether a task started them. */
  const agents = new Map<
    string,
    {
      ref: SpanRef;
      text: string;
      ended: boolean;
      task: boolean;
      /** Facts learned after its span began (its model, a late start): they go on the end. */
      extra: Record<string, Value>;
    }
  >();
  /** Sub-agents' open tool calls, by `<agent>\u0000<call>`. */
  const subCalls = new Map<string, { ref: SpanRef; agent: string }>();
  const subKey = (agent: string, call: string) => `${agent}\u0000${call}`;

  const here = (): SpanRef | null => turn?.ref ?? background;
  const remember = (id: string, ref: SpanRef) => {
    turns.delete(id);
    turns.set(id, ref);
    if (turns.size > kitDefaults.telemetry.turns)
      turns.delete(turns.keys().next().value as string);
  };

  const point = (type: string, attrs: Attrs, at?: string, inSpan = here()) =>
    t.point({ type, agent, in: inSpan, attrs, ...(at ? { at } : {}) });

  const blocks = (p: PackFacts): Value =>
    p.placed.map((b) => ({
      id: b.id,
      source: b.source,
      delivery: b.delivery,
      level: b.level,
      tokens: b.tokens,
      hash: b.hash,
      ...(b.ref === undefined ? {} : { ref: b.ref }),
      ...(full ? blobAttr("blob", b.text) : {}),
    }));

  const packAttrs = (p: PackFacts): Attrs => ({
    tokens: p.tokens,
    placed: blocks(p),
    omitted: p.omitted.map((x) => ({
      id: x.id,
      source: x.source,
      delivery: x.delivery,
      level: x.level,
      retrievable: x.retrievable,
      ...(x.ref === undefined ? {} : { ref: x.ref }),
    })),
    unchanged: p.unchanged,
    already: p.already,
    ...(p.problems.length
      ? { problems: p.problems.map((x) => ({ ...x }) as Value) }
      : {}),
  });

  const blobAttr = (key: string, value: string): Attrs => {
    const ref = t.blob(value);
    return ref ? { [key]: { blob: ref.blob, chars: ref.chars } } : {};
  };

  const failedAttr = (failed: readonly { source: string; error: string }[]) =>
    failed.length
      ? {
          failed: failed.map((f) => ({
            source: f.source,
            error: f.error,
          })),
        }
      : {};

  /** The runtime's words so far, as one point. */
  const said = (at?: string) => {
    if (!text) return;
    const words = text;
    text = "";
    point(
      "text",
      {
        chars: words.length,
        ...(full ? blobAttr("text", words) : {}),
      },
      at,
    );
  };

  function contextPoint(e: ContextEvent, inSpan: SpanRef | null) {
    switch (e.kind) {
      case "opened":
      case "resumed":
        point(
          `context.${e.kind}`,
          {
            session: e.session,
            plan: e.plan,
            ...(e.kind === "opened"
              ? {
                  reason: e.reason,
                  warm: e.warm,
                  ...(e.previous ? { previous: e.previous } : {}),
                  ...(e.trigger ? { trigger: e.trigger } : {}),
                }
              : {}),
            chars: e.text.length,
            ...packAttrs(e.pack),
            ...failedAttr(e.failed),
            ...(full ? blobAttr("text", e.text) : {}),
          },
          e.at,
          inSpan,
        );
        return;
      case "open_failed":
        point(
          "context.open_failed",
          {
            reason: e.reason,
            ...(typeof e.failed === "string"
              ? { error: e.failed }
              : failedAttr(e.failed)),
          },
          e.at,
          inSpan,
        );
        return;
      case "sent":
        point(
          "context.sent",
          {
            session: e.session,
            message: e.messageId,
            replayed: e.replayed,
            ...(e.pending ? { pending: true } : {}),
            images: e.images,
            opening: e.opening,
            chars: e.text.length,
            ...(e.pack ? packAttrs(e.pack) : {}),
            ...(e.drift
              ? {
                  "drift.changes": e.drift.changes,
                  "drift.tokens": e.drift.tokens,
                  "drift.sent": e.drift.sent,
                }
              : {}),
            ...(e.budget
              ? { "budget.turn": e.budget.turn, "budget.used": e.budget.used }
              : {}),
            ...failedAttr(e.failed),
            ...(full ? blobAttr("text", e.text) : {}),
          },
          e.at,
          inSpan,
        );
        return;
      case "decided":
        point(
          "context.decided",
          {
            event: e.event,
            action: e.decision.action,
            ...("reason" in e.decision ? { reason: e.decision.reason } : {}),
            ...("warm" in e.decision ? { warm: e.decision.warm } : {}),
            ...("due" in e.decision ? { due: e.decision.due } : {}),
            outcome: e.outcome,
            ...(e.session ? { session: e.session } : {}),
            ...(e.next ? { next: e.next } : {}),
            ...(e.failed === undefined
              ? {}
              : typeof e.failed === "string"
                ? { error: e.failed }
                : failedAttr(e.failed)),
          },
          e.at,
          inSpan,
        );
        return;
      case "committed":
      case "withdrawn":
        point(
          `context.${e.kind}`,
          { session: e.session, message: e.messageId },
          e.at,
          inSpan,
        );
        return;
      case "compacted":
        point("context.compacted", { session: e.session }, e.at, inSpan);
        return;
      case "synced":
        point(
          "context.synced",
          { upserted: e.upserted, removed: e.removed },
          e.at,
          inSpan,
        );
        return;
      case "sync_failed":
        point("context.sync_failed", { error: e.error }, e.at, inSpan);
        return;
      case "recorded":
        return;
    }
  }

  /** The runtime's record: its own tool calls, its words, its plan. */
  function recorded(e: Extract<ContextEvent, { kind: "recorded" }>) {
    const r = e.event;
    switch (r.kind) {
      case "tool_started": {
        said(r.at);
        if (calls.has(r.callId)) return;
        const input = r.input;
        const ref = t.begin({
          type: spanTypes.tool,
          name: r.tool,
          agent,
          parent: here(),
          at: r.at,
          attrs: {
            call: r.callId,
            origin: "runtime",
            session: e.session,
            ...(input === undefined ? {} : { inputHash: hashOf(input) }),
            ...(masked && input !== undefined ? { input } : {}),
          },
        });
        calls.set(r.callId, {
          ref,
          tool: r.tool,
          origin: "runtime",
          ...(input === undefined ? {} : { input }),
        });
        return;
      }
      case "tool_input": {
        const c = calls.get(r.callId);
        if (c?.origin === "runtime") c.input = r.input;
        return;
      }
      case "tool_ended": {
        const c = calls.get(r.callId);
        if (!c || c.origin !== "runtime") return;
        calls.delete(r.callId);
        t.end(c.ref, {
          status: r.failed ? "error" : "ok",
          at: r.at,
          attrs: {
            failed: r.failed,
            ...(c.input === undefined ? {} : { inputHash: hashOf(c.input) }),
            ...(masked && c.input !== undefined ? { input: c.input } : {}),
          },
        });
        return;
      }
      case "text":
        text += r.text;
        return;
      case "turn_ended":
        said(r.at);
        return;
      case "plan":
        point(
          "plan",
          {
            steps: r.steps.length,
            open: r.steps.filter((s) => s.state !== "done").length,
            ...(masked
              ? {
                  items: r.steps.map((s) => ({
                    state: s.state,
                    text: s.text,
                  })),
                }
              : {}),
          },
          r.at,
        );
        return;
    }
  }

  /** A sub-agent's words so far, as one point in its span. */
  function subSaid(a: { ref: SpanRef; text: string }, at?: string) {
    if (!a.text) return;
    const words = a.text;
    a.text = "";
    point(
      "text",
      {
        chars: words.length,
        ...(full ? blobAttr("text", words) : {}),
      },
      at,
      a.ref,
    );
  }

  function endAgent(
    name: string,
    status: SpanStatus,
    attrs: Attrs = {},
    at?: string,
  ) {
    const a = agents.get(name);
    if (!a || a.ended) return;
    subSaid(a, at);
    for (const [k, c] of subCalls)
      if (c.agent === name) {
        t.end(c.ref, { status: "aborted", ...(at ? { at } : {}) });
        subCalls.delete(k);
      }
    a.ended = true;
    t.end(a.ref, {
      status,
      ...(at ? { at } : {}),
      attrs: { ...a.extra, ...attrs },
    });
  }

  function subagent(e: Extract<DriverEvent, { kind: "subagent" }>) {
    const ev = e.event;
    const at = new Date(ev.at).toISOString();
    const had = agents.get(e.agent);
    const live = had && !had.ended ? had : undefined;
    const startedFacts = (s: Extract<SubagentEvent, { kind: "started" }>) => ({
      ...(s.type ? { type: s.type } : {}),
      ...(s.model ? { model: s.model } : {}),
      ...(masked && s.title ? { title: s.title } : {}),
    });
    const open = (facts: Record<string, Value>, task: boolean) => {
      const parent =
        (e.call
          ? e.parent
            ? subCalls.get(subKey(e.parent, e.call))?.ref
            : calls.get(e.call)?.ref
          : undefined) ??
        (e.parent
          ? (() => {
              const p = agents.get(e.parent);
              return p && !p.ended ? p.ref : undefined;
            })()
          : undefined) ??
        here();
      const ref = t.begin({
        type: spanTypes.agent,
        name: typeof facts.type === "string" ? facts.type : "agent",
        agent,
        parent,
        at,
        ...(had ? { links: [had.ref] } : {}),
        attrs: {
          subagent: e.agent,
          ...(e.call ? { call: e.call } : {}),
          ...(e.parent ? { parentAgent: e.parent } : {}),
          ...facts,
        },
      });
      const a = {
        ref,
        text: "",
        ended: false,
        task,
        extra: {} as Record<string, Value>,
      };
      agents.delete(e.agent);
      agents.set(e.agent, a);
      if (agents.size > SUBAGENTS) {
        const oldest = agents.keys().next().value as string;
        endAgent(oldest, "aborted");
        agents.delete(oldest);
      }
      return a;
    };
    if (ev.kind === "started") {
      if (live) {
        // Seen before its task said so: what the start says goes on the end.
        live.task = true;
        Object.assign(live.extra, startedFacts(ev));
      } else open(startedFacts(ev), true);
      return;
    }
    if (ev.kind === "ended") {
      endAgent(
        e.agent,
        agentStatus(ev.status),
        {
          state: ev.status,
          ...(masked && ev.summary ? { summary: ev.summary } : {}),
        },
        at,
      );
      return;
    }
    const a = live ?? open({}, false);
    switch (ev.kind) {
      case "tool_started": {
        subSaid(a, at);
        const input = ev.input;
        const ref = t.begin({
          type: spanTypes.tool,
          name: ev.tool,
          agent,
          parent: a.ref,
          at,
          attrs: {
            call: ev.callId,
            origin: "runtime",
            subagent: e.agent,
            ...(input === undefined ? {} : { inputHash: hashOf(input) }),
            ...(masked && input !== undefined ? { input } : {}),
          },
        });
        subCalls.set(subKey(e.agent, ev.callId), { ref, agent: e.agent });
        return;
      }
      case "tool_ended": {
        const k = subKey(e.agent, ev.callId);
        const c = subCalls.get(k);
        if (!c) return;
        subCalls.delete(k);
        t.end(c.ref, {
          status: ev.failed ? "error" : "ok",
          at,
          attrs: { failed: ev.failed },
        });
        return;
      }
      case "text":
        a.text += ev.text;
        return;
      case "model":
        a.extra.model = ev.model;
        return;
      case "turn_ended":
        subSaid(a, at);
        point("turn_ended", { outcome: ev.outcome }, at, a.ref);
        return;
    }
  }

  function begin(tn: Turn) {
    const prior = turns.get(tn.id);
    const parent = tn.parent ? turns.get(tn.parent) : undefined;
    const first = waiting[0];
    const ref = t.begin({
      type: spanTypes.turn,
      name: tn.id,
      agent,
      ...(prior ? { parent: null, trace: prior.trace } : {}),
      ...(first ? { at: first.at } : {}),
      ...(parent || prior
        ? { links: [...(parent ? [parent] : []), ...(prior ? [prior] : [])] }
        : {}),
      attrs: {
        conversation,
        ...(o.run === undefined ? {} : { run: o.run }),
        turn: tn.id,
        reason: tn.reason,
        attempt: tn.attempt,
        focus: tn.focus,
        ...(tn.parent ? { parent: tn.parent } : {}),
        ...(tn.native ? { native: true } : {}),
        ...(tn.read?.length
          ? {
              read: tn.read.map((r) => ({
                stream: r.stream,
                from: r.from,
                to: r.to,
              })),
            }
          : {}),
        ...(masked && tn.note !== undefined ? { note: tn.note } : {}),
      },
    });
    turn = { ref, id: tn.id, attempt: tn.attempt };
    remember(tn.id, ref);
    const early = waiting;
    waiting = [];
    for (const e of early) contextPoint(e, ref);
  }

  const watch: AgentWatch = {
    on: true,
    bind(r) {
      run = r;
    },
    run(e) {
      switch (e.kind) {
        case "turn_started":
          if (turn) t.end(turn.ref, { status: "aborted" });
          begin(e.turn);
          return;
        case "turn_ended": {
          const end = e.end;
          // A turn whose send failed never started: it is one span all the same.
          if (!turn || turn.id !== end.turn.id) begin(end.turn);
          const ref = (turn as { ref: SpanRef }).ref;
          said();
          for (const [id, c] of calls)
            if (c.ref.trace === ref.trace) {
              t.end(c.ref, { status: "aborted" });
              calls.delete(id);
            }
          // A sub-agent no task started ends with the turn; one a task started ends with its task.
          for (const [name, a] of agents)
            if (!a.ended && !a.task && a.ref.trace === ref.trace)
              endAgent(name, "aborted");
          t.end(ref, {
            status: turnStatus(end.outcome),
            ...(end.outcome === "completed"
              ? {}
              : { error: end.failure ?? end.reason ?? end.outcome }),
            attrs: {
              outcome: end.outcome,
              ...(end.outcome === "completed"
                ? {}
                : { "error.shape": turnErrorShape(end) }),
              ...(end.failure ? { failure: end.failure } : {}),
              ...(end.reason ? { why: end.reason } : {}),
              ms: end.ms,
              ...(end.firstOutputMs === undefined
                ? {}
                : { firstOutputMs: end.firstOutputMs }),
              posted: end.posted,
              ...(end.posts?.length ? { posts: end.posts } : {}),
              unanswered: end.unanswered,
              next: e.next ? (e.next.resend ? "resend" : "follow_up") : "none",
              ...(e.next?.delayMs === undefined
                ? {}
                : { nextDelayMs: e.next.delayMs }),
              ...tokens(end.usage),
            },
          });
          last = ref;
          turn = null;
          return;
        }
        case "notice":
          point("notice", { streams: e.streams, steered: e.steered });
          return;
        case "steer_dropped":
          point("steer_dropped", {
            turn: e.turn.id,
            streams: e.read.map((r) => r.stream),
          });
          return;
        case "stalled":
          point("stalled", { quietMs: e.quietMs, last: e.last });
          return;
        case "recovered":
          point("recovered", { action: e.action, turn: e.turn.id });
          return;
        case "approval":
          point("approval", { request: e.requestId, type: e.type });
          return;
        case "task":
          point("task", {
            state: e.state,
            task: e.taskId,
            ...(e.state === "cancelled"
              ? e.by === undefined
                ? {}
                : { by: e.by }
              : {
                  ...(e.status ? { status: e.status } : {}),
                  ...(masked && e.summary ? { summary: e.summary } : {}),
                }),
          });
          return;
        case "usage": {
          // Where it happened: a sub-agent session's in its span.
          const a = e.session ? agents.get(e.session) : undefined;
          point(
            "usage",
            {
              ...(e.session ? { session: e.session } : {}),
              ...tokens(e.tokens),
              ...tokens(e.unattributed, "unattributed"),
            },
            undefined,
            a && !a.ended ? a.ref : here(),
          );
          return;
        }
        case "parked":
          point("parked", { streams: e.streams }, undefined, null);
          return;
        case "screened":
          point(
            "screened",
            {
              results: e.results.map((r) => ({
                stream: r.stream,
                verdict: r.verdict,
                ...(r.from === undefined ? {} : { from: r.from }),
                ...(r.to === undefined ? {} : { to: r.to }),
                ...(r.error ? { error: r.error } : {}),
              })),
            },
            undefined,
            null,
          );
          return;
        case "background":
          if (e.state === "started") {
            if (background) t.end(background, { status: "aborted" });
            background = t.begin({
              type: spanTypes.background,
              name: e.name,
              agent,
              attrs: { conversation },
            });
          } else if (background) {
            t.end(background, {
              status: e.state === "ended" ? "ok" : "aborted",
              attrs: {
                state: e.state,
                ...(e.state === "cancelled" && e.by !== undefined
                  ? { by: e.by }
                  : {}),
              },
            });
            background = null;
          }
          return;
        case "error":
          point("error", { error: e.error });
          return;
      }
    },
    tool(e, scope) {
      if (e.kind === "started") {
        const had = calls.get(e.id);
        if (had) {
          // The runtime told of this call first: one span, the kit's from here.
          if (had.origin === "runtime") {
            const info = known.get(e.tool);
            had.origin = "kit";
            had.took = {
              origin: "kit",
              ...(info
                ? {
                    effect: info.effect,
                    from: info.from,
                    exposure: info.exposure,
                  }
                : {}),
              inputHash: hashOf(json(e.input)),
              ...(masked ? { input: e.input as Value, detail: e.detail } : {}),
            };
          }
          return;
        }
        let parent: SpanRef | null =
          (e.parent ? calls.get(e.parent)?.ref : undefined) ?? null;
        if (!parent && !e.parent)
          // A kit tool the runtime calls under its own name (an MCP host tool).
          for (const c of [...calls.values()].reverse())
            if (c.origin === "runtime" && hostsName(c.tool, e.tool)) {
              parent = c.ref;
              break;
            }
        parent ??= here();
        const info = known.get(e.tool);
        const input = json(e.input);
        const ref = t.begin({
          type: spanTypes.tool,
          name: e.tool,
          agent,
          parent,
          at: new Date(e.at).toISOString(),
          attrs: {
            call: e.id,
            origin: "kit",
            ...(e.parent ? { parentCall: e.parent } : {}),
            ...(scope ? { turn: scope.turn } : {}),
            ...(info
              ? {
                  effect: info.effect,
                  from: info.from,
                  exposure: info.exposure,
                }
              : {}),
            ...(e.title ? { title: e.title } : {}),
            inputHash: hashOf(input),
            ...(masked ? { input: e.input as Value, detail: e.detail } : {}),
          },
        });
        calls.set(e.id, { ref, tool: e.tool, origin: "kit" });
        return;
      }
      const c = calls.get(e.id);
      if (!c) return;
      calls.delete(e.id);
      const finish = (extra: Attrs = {}) =>
        t.end(c.ref, {
          status: toolStatus(e.outcome),
          ...(e.outcome === "ok" ? {} : { error: e.outcome }),
          at: new Date(e.at).toISOString(),
          attrs: {
            outcome: e.outcome,
            ...(e.retry ? { retry: e.retry } : {}),
            ...(e.issues ? { issues: e.issues } : {}),
            ...(e.cut ? { cutFrom: e.cut.chars } : {}),
            ...(e.policy ? { policy: e.policy } : {}),
            ...(e.asked ? { asked: e.asked } : {}),
            chars: e.chars,
            maxChars: e.maxChars,
            ms: e.ms,
            ...factsOf(e.facts),
            ...(masked ? { summary: e.summary } : {}),
            ...c.took,
            ...extra,
          },
        });
      // The outer call's text comes when it returns (`output`).
      if (full && !e.parent) ending.set(e.id, finish as () => void);
      else finish();
    },
    output(callId, value) {
      const finish = ending.get(callId) as ((a?: Attrs) => void) | undefined;
      if (!finish) return;
      ending.delete(callId);
      finish(blobAttr("output", value));
    },
    awaitsOutput: () => full,
    context(e) {
      if (e.kind === "recorded") {
        recorded(e);
        return;
      }
      if (turn) {
        contextPoint(e, turn.ref);
        return;
      }
      // Sent before its turn starts: it goes into that turn.
      if (run?.current()) {
        waiting.push(e);
        return;
      }
      if (e.kind === "synced" || e.kind === "sync_failed") {
        contextPoint(e, last);
        return;
      }
      if (
        e.kind === "decided" &&
        e.decision.action === "none" &&
        e.outcome === "none"
      )
        return;
      contextPoint(e, background);
    },
    driver(e) {
      if (e.kind === "subagent") {
        subagent(e);
        return;
      }
      if (e.kind !== "model") return;
      // When the call began, as the runtime says; else counted back from now.
      const start = new Date(e.startedAt ?? Date.now() - (e.ms ?? 0));
      const end = new Date(start.getTime() + (e.ms ?? 0));
      const ref = t.begin({
        type: spanTypes.model,
        name: e.model ?? "model",
        agent,
        parent: here(),
        at: start.toISOString(),
        attrs: { ...(e.provider ? { provider: e.provider } : {}) },
      });
      t.end(ref, {
        at: end.toISOString(),
        status:
          e.stop === "aborted"
            ? "aborted"
            : e.error || e.stop === "error"
              ? "error"
              : "ok",
        ...(e.error ? { error: e.error } : {}),
        attrs: {
          ...(e.stop ? { stop: e.stop } : {}),
          ...(e.ms === undefined ? {} : { ms: e.ms }),
          ...tokens(e.tokens),
          ...(e.output === undefined ? {} : { chars: e.output.length }),
          ...(full && e.output ? blobAttr("output", e.output) : {}),
        },
      });
    },
    surface(tools) {
      known.clear();
      for (const x of tools) known.set(x.name, x);
      const seen = json(tools);
      if (seen === surfaceSeen) return;
      surfaceSeen = seen;
      point(
        "tools",
        {
          count: tools.length,
          always: tools.filter((x) => x.exposure === "always").length,
          schemaChars: tools
            .filter((x) => x.exposure === "always")
            .reduce((n, x) => n + x.schemaChars + x.descriptionChars, 0),
          tools: tools.map((x) => ({ ...x })),
        },
        undefined,
        null,
      );
    },
    link(l) {
      if (l.state === "connecting" || linked.get(l.bridge) === l.state) return;
      linked.set(l.bridge, l.state);
      point(
        `bridge.${l.state}`,
        {
          bridge: l.bridge,
          ...(l.error === undefined ? {} : { error: l.error }),
        },
        undefined,
        null,
      );
    },
    plugin(name) {
      const typed = (type: string) => `${name}.${type}`;
      return {
        content: t.content,
        point: (type, attrs = {}) => point(typed(type), attrs),
        span(type, spanName, attrs = {}) {
          const ref = t.begin({
            type: typed(type),
            name: spanName,
            agent,
            parent: here(),
            attrs,
          });
          return {
            ref,
            point: (pt, a = {}) =>
              t.point({ type: typed(pt), agent, in: ref, attrs: a }),
            end: (x = {}) =>
              t.end(ref, {
                ...(x.status ? { status: x.status } : {}),
                ...(x.error === undefined ? {} : { error: x.error }),
                ...(x.attrs ? { attrs: x.attrs } : {}),
              }),
          };
        },
        blob: (value) => t.blob(value),
      };
    },
    close() {
      for (const finish of ending.values()) finish();
      ending.clear();
      const over = { status: "aborted" as const, attrs: { closed: true } };
      for (const c of calls.values()) t.end(c.ref, over);
      calls.clear();
      said();
      for (const name of agents.keys())
        endAgent(name, "aborted", { closed: true });
      if (turn) t.end(turn.ref, over);
      turn = null;
      if (background) t.end(background, over);
      background = null;
    },
  };
  return watch;
}

/** A line about a tool for the surface: its schema and description sizes. */
export function surfaceOf(
  tool: {
    name: string;
    description: string;
    effect: string;
    input: { json(): unknown };
    idempotent?: boolean;
    external?: boolean;
    dispatches?: boolean;
  },
  from: string,
  exposure: "always" | "discover",
): SurfaceTool {
  return {
    name: tool.name,
    from,
    exposure,
    effect: tool.effect,
    schemaChars: json(tool.input.json()).length,
    descriptionChars: tool.description.length,
    ...(tool.idempotent ? { idempotent: true as const } : {}),
    ...(tool.external ? { external: true as const } : {}),
    ...(tool.dispatches ? { dispatches: true as const } : {}),
  };
}
