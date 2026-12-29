/**
 * The driver over oar: follows the conversation's current session as the
 * context engine opens and recycles it (`engine.session`, then the host's
 * `live`), reads the root agent's events, steers and aborts. Nothing here
 * names a runtime: whether it can steer is whether the session has `steer`,
 * and stop a background task, `stopTask`.
 *
 * On binding to a new session the driver replays that session's retained
 * events first, so a turn that ended before the bind is not missed.
 *
 * A turn the runtime runs without a send of ours shows as `turn_active`
 * while no turn is open: the driver reports it as `runtime_turn`.
 *
 * A runtime can deal with a prompt itself and begin no turn for it
 * (`input_handled`): nothing would end the turn then, so it is reported as
 * completed there.
 *
 * A steer the runtime took can still be lost: it says so (`input_dropped`),
 * or its turn ends and names the inputs it covered (`inputIds`) without it.
 * A steer that came too late for its turn can open one of the runtime's own,
 * so that is waited for a moment (`steerGraceMs`); a steer the next turn does
 * not cover either, or that the session is left with, is lost. Each is
 * reported as `steer_dropped`. A turn that names no inputs is taken to have
 * covered them all.
 *
 * A runtime whose sub-agents are sessions of their own (codex child threads)
 * reports their records in the same stream, under the child's `sessionId`
 * and with `agentPath` `[]`. Only the root session's facts are the run's: a
 * child's turn ending is not ours. Its usage still counts (under its own
 * session, so the run adds what it grew), and so do its approval requests
 * (someone has to answer them) and the process exiting.
 */

import type { Event, Session } from "@botiverse/oar";
import type {
  Driver,
  DriverEvent,
  SubagentEvent,
  Tokens,
} from "@rien7/agent-run";
import { inputOf } from "./context.ts";
import { oarDefaults } from "./defaults.ts";

export interface OarDriverOptions {
  engine: {
    session(conversation: string): Promise<string | null>;
    recycle(
      conversation: string,
      reason: "switch" | "restart",
    ): Promise<unknown>;
  };
  /**
   * The live session by id (`oarHost(...).live`): the same object for as long
   * as it is live, another once it was resumed, none once its host closed it.
   */
  live: (session: string) => Session | undefined;
  conversation: string;
  /** How long the runtime has to take up a steer its turn ended without. Default: oarDefaults.driver.steerGraceMs. */
  steerGraceMs?: number;
  /** A steer's images as files, for a session that takes none. Default: oarDefaults.host.imagesText. */
  imagesText?: (paths: readonly string[]) => string;
}

/**
 * The run's reading of one oar event (the root agent of `root`, the root
 * session's id; null: not a fact the run uses). Without `root` every
 * session's record reads as the root's.
 */
export function driverEvent(e: Event, root?: string): DriverEvent | null {
  if (e.agentPath.length > 0) return { kind: "activity" };
  if (root !== undefined && e.sessionId !== root) {
    switch (e.kind) {
      case "usage":
      case "app_request":
      case "app_answered":
      case "app_request_cancelled":
      case "exited":
        break;
      case "turn_started":
      case "control_rejected":
        return null;
      default:
        return { kind: "activity" };
    }
  }
  switch (e.kind) {
    case "usage": {
      // The session's own total where the runtime has one (it covers sub-agents), else the root's.
      const t = e.usage.total ?? e.usage.tokens;
      if (!t) return { kind: "activity" };
      return {
        kind: "usage",
        tokens: tokensOf(t),
        // The root's own part, when the total covers more.
        ...(e.usage.total && e.usage.tokens
          ? { own: tokensOf(e.usage.tokens) }
          : {}),
      };
    }
    case "turn_ended": {
      const o = e.outcome;
      if (o.kind === "failed")
        return {
          kind: "turn_ended",
          outcome: "failed",
          failure: o.failure,
          reason: o.reason,
        };
      return { kind: "turn_ended", outcome: o.kind };
    }
    case "app_request":
      return { kind: "approval", requestId: e.requestId, type: e.type };
    case "app_answered":
    case "app_request_cancelled":
      return { kind: "approval_answered", requestId: e.requestId };
    case "exited":
      return e.reason === undefined
        ? { kind: "exited" }
        : { kind: "exited", reason: e.reason };
    // Only background work matters: a foreground task ends inside its own turn.
    case "task_started":
      return e.background && !e.ambient
        ? {
            kind: "task_started",
            taskId: e.taskId,
            type: e.taskType,
            ...(e.description ? { title: e.description } : {}),
          }
        : { kind: "activity" };
    case "task_updated":
      return e.background
        ? {
            kind: "task_started",
            taskId: e.taskId,
            ...(e.description ? { title: e.description } : {}),
          }
        : { kind: "activity" };
    case "task_ended":
      return {
        kind: "task_ended",
        taskId: e.taskId,
        status: e.status,
        ...(e.summary ? { summary: e.summary } : {}),
      };
    // What the model puts out itself.
    case "text_delta":
    case "reasoning":
    case "tool_call_started":
    case "tool_call_input_delta":
      return { kind: "activity", output: true };
    case "turn_started":
    case "control_rejected":
      return null;
    default:
      return { kind: "activity" };
  }
}

/** What the driver remembers of sub-agents' tasks, to name the sub-agent their events are about. */
export interface SubagentTasks {
  tasks: Map<
    string,
    {
      agent?: string;
      call?: string;
      parent?: string;
      ended?: boolean;
      started?: Extract<SubagentEvent, { kind: "started" }>;
    }
  >;
}

export const subagentTasks = (): SubagentTasks => ({ tasks: new Map() });

/** The sub-agent an event is about (null: the root agent): a child session's id, then the path within. */
export function subagentOf(
  e: { sessionId: string; agentPath: readonly string[] },
  root: string,
): string | null {
  const parts = [
    ...(e.sessionId === root ? [] : [e.sessionId]),
    ...e.agentPath,
  ];
  return parts.length ? parts.join("/") : null;
}

/**
 * What one oar event says a sub-agent did, as driver events: its task's
 * start and end (reported by whoever started it), and its own tool calls,
 * words, model and turns. A task is a sub-agent's when the runtime names
 * the child (`childSessionId`, `childAgentPath`) or calls it an agent.
 */
export function subagentEvents(
  e: Event,
  root: string,
  s: SubagentTasks,
): DriverEvent[] {
  const at = e.receivedAt;
  const reporter = subagentOf(e, root);
  const out = (
    agent: string,
    event: SubagentEvent,
    via?: { call?: string; parent?: string },
  ): DriverEvent => ({
    kind: "subagent",
    agent,
    ...(via?.call ? { call: via.call } : {}),
    ...(via?.parent ? { parent: via.parent } : {}),
    event,
  });
  const childOf = (x: {
    childSessionId?: string;
    childAgentPath?: readonly string[];
  }): string | undefined =>
    x.childSessionId ??
    (x.childAgentPath?.length
      ? (subagentOf(
          { sessionId: e.sessionId, agentPath: x.childAgentPath },
          root,
        ) ?? undefined)
      : undefined);
  switch (e.kind) {
    case "task_started": {
      const agent = childOf(e);
      if (!agent && e.taskType !== "agent") return [];
      const started: Extract<SubagentEvent, { kind: "started" }> = {
        kind: "started",
        at,
        ...(e.subagentType || e.nativeType
          ? { type: e.subagentType ?? e.nativeType }
          : {}),
        ...(e.description ? { title: e.description } : {}),
        ...(e.model ? { model: e.model } : {}),
      };
      const task = {
        ...(agent ? { agent } : {}),
        ...(e.toolCallId ? { call: e.toolCallId } : {}),
        ...(reporter ? { parent: reporter } : {}),
        started,
      };
      s.tasks.set(e.taskId, task);
      // Only what is still running is kept.
      if (s.tasks.size > 500)
        s.tasks.delete(s.tasks.keys().next().value as string);
      return agent ? [out(agent, started, task)] : [];
    }
    case "task_updated": {
      const task = s.tasks.get(e.taskId);
      if (!task) return [];
      const learned = !task.agent ? childOf(e) : undefined;
      if (learned) {
        task.agent = learned;
        return task.started
          ? [out(learned, { ...task.started, at }, task)]
          : [];
      }
      // A sub-agent that took up work again after its task ended.
      if (task.agent && task.ended && e.status === "running") {
        task.ended = false;
        return [
          out(
            task.agent,
            {
              kind: "started",
              at,
              ...(e.description ? { title: e.description } : {}),
            },
            task,
          ),
        ];
      }
      return [];
    }
    case "task_ended": {
      const task = s.tasks.get(e.taskId);
      if (!task?.agent) return [];
      task.ended = true;
      return [
        out(
          task.agent,
          {
            kind: "ended",
            at,
            status: e.status,
            ...(e.summary ? { summary: e.summary } : {}),
          },
          task,
        ),
      ];
    }
  }
  if (!reporter) return [];
  switch (e.kind) {
    case "tool_call_started":
      return [
        out(reporter, {
          kind: "tool_started",
          at,
          callId: e.callId,
          tool: e.toolName ?? e.tool,
          ...(e.input === undefined ? {} : { input: e.input }),
        }),
      ];
    case "tool_call_ended":
      return [
        out(reporter, {
          kind: "tool_ended",
          at,
          callId: e.callId,
          failed:
            e.result === "failed" ||
            (typeof e.exitCode === "number" && e.exitCode !== 0),
        }),
      ];
    case "text_delta":
      return [out(reporter, { kind: "text", at, text: e.text })];
    case "model":
      return [out(reporter, { kind: "model", at, model: e.model })];
    case "turn_ended":
      return [
        out(reporter, { kind: "turn_ended", at, outcome: e.outcome.kind }),
      ];
    default:
      return [];
  }
}

function tokensOf(t: {
  input: number;
  output: number;
  reasoning?: number;
  cacheRead?: number;
  cacheWrite?: number;
}): Tokens {
  return {
    input: t.input,
    output: t.output,
    ...(t.reasoning === undefined ? {} : { reasoning: t.reasoning }),
    ...(t.cacheRead === undefined ? {} : { cacheRead: t.cacheRead }),
    ...(t.cacheWrite === undefined ? {} : { cacheWrite: t.cacheWrite }),
  };
}

export function oarDriver(options: OarDriverOptions): Driver {
  const listeners = new Set<(e: DriverEvent) => void>();
  let current: { id: string; session: Session; off: () => void } | null = null;
  const emit = (e: DriverEvent) => {
    for (const l of listeners) l(e);
  };
  /** What the current session asked and nobody answered. */
  const asked = new Set<string>();
  /** The current session's background tasks. */
  const running = new Set<string>();
  /** Whether a turn is open in the current session: ours from its prompt, else the runtime's own. */
  let open = false;
  /** Our prompt, until the runtime shows a turn for it: by its request id. */
  let prompted: string | null = null;
  /** Our prompt was dropped, and its turn told as ended: an end the runtime still says of it is not another's. */
  let dropped = false;
  /** Steers sent, until it is known whether the model got them, by input id. */
  const steers = new Map<
    string,
    {
      id?: string;
      requestId?: string;
      /** `steer` answered true: from then on a loss is reported. */
      taken: boolean;
      /** A turn ended without it. */
      missed: boolean;
      lost: boolean;
    }
  >();
  let grace: ReturnType<typeof setTimeout> | null = null;
  const lose = (inputId: string) => {
    const s = steers.get(inputId);
    if (!s) return;
    steers.delete(inputId);
    s.lost = true;
    if (s.taken && s.id !== undefined)
      emit({ kind: "steer_dropped", id: s.id });
  };
  const loseAll = () => {
    if (grace) clearTimeout(grace);
    grace = null;
    for (const inputId of [...steers.keys()]) lose(inputId);
  };
  /** What an event of the root session says of the steers. */
  const follow = (e: Event) => {
    if (steers.size === 0) return;
    switch (e.kind) {
      case "input_dropped": {
        const at =
          e.inputId ??
          [...steers].find(
            ([, s]) => s.requestId !== undefined && s.requestId === e.requestId,
          )?.[0];
        if (at !== undefined) lose(at);
        return;
      }
      // The runtime dealt with it itself, or began a turn for it.
      case "input_handled":
      case "turn_active":
        if (e.inputId !== undefined) steers.delete(e.inputId);
        return;
      case "exited":
        loseAll();
        return;
      case "turn_ended": {
        if (e.inputIds === undefined) {
          steers.clear();
          return;
        }
        for (const inputId of e.inputIds) steers.delete(inputId);
        for (const [inputId, s] of [...steers])
          if (s.missed) lose(inputId);
          else s.missed = true;
        if (grace) clearTimeout(grace);
        grace = null;
        if (steers.size > 0)
          grace = setTimeout(() => {
            grace = null;
            // A turn that began meanwhile answers for them as it ends.
            if (!open)
              for (const [inputId, s] of [...steers])
                if (s.missed) lose(inputId);
          }, options.steerGraceMs ?? oarDefaults.driver.steerGraceMs);
        return;
      }
    }
  };
  /** Whether a dropped input is our prompt, still without a turn. Some runtimes name only its input id, which its request has. */
  const isPrompt = (
    session: Session,
    e: Extract<Event, { kind: "input_dropped" }>,
  ) =>
    prompted !== null &&
    (e.requestId !== undefined
      ? e.requestId === prompted
      : session
          .records()
          .some(
            (r) =>
              r.kind === "request" &&
              r.id === prompted &&
              r.body.kind === "prompt" &&
              r.body.inputId === e.inputId,
          ));
  const detach = () => {
    current?.off();
    current = null;
    open = false;
    prompted = null;
    dropped = false;
    loseAll();
    // Its background work went with it.
    for (const taskId of [...running]) {
      running.delete(taskId);
      emit({ kind: "task_ended", taskId, status: "lost" });
    }
    // Nobody can answer a session that was left: its requests are withdrawn.
    for (const requestId of [...asked]) {
      asked.delete(requestId);
      emit({ kind: "approval_answered", requestId });
    }
  };
  return {
    async bind() {
      const id = await options.engine.session(options.conversation);
      const session = id ? options.live(id) : undefined;
      // A refresh resumes the session under its id: that is another one to follow.
      if (id === current?.id && (!session || session === current?.session))
        return;
      detach();
      if (!id || !session) return;
      const subs = subagentTasks();
      const off = session.events(
        (e) => {
          // Its host closed it (for a refresh, or a new session in its place):
          // the runtime did not exit on anyone.
          if (e.kind === "exited" && !open && options.live(id) !== session) {
            if (current?.session === session) detach();
            return;
          }
          if (e.agentPath.length === 0 && e.sessionId === session.id) {
            const handled =
              e.kind === "input_handled" && open && e.requestId === prompted;
            const lost =
              e.kind === "input_dropped" && open && isPrompt(session, e)
                ? e
                : null;
            const late = e.kind === "turn_ended" && dropped;
            if (late) dropped = false;
            if (e.kind === "turn_started") {
              open = true;
              prompted = e.requestId;
              dropped = false;
            } else if (
              e.kind === "control_rejected" &&
              e.requestId === prompted
            ) {
              // Who sent it was told.
              open = false;
              prompted = null;
            } else if (e.kind === "turn_active") {
              // Whatever turn this is, its own end is told.
              prompted = null;
              dropped = false;
              if (!open) {
                open = true;
                emit({ kind: "runtime_turn" });
              }
            }
            follow(e);
            if (handled) {
              open = false;
              prompted = null;
              emit({ kind: "turn_ended", outcome: "completed" });
              return;
            }
            if (lost) {
              open = false;
              prompted = null;
              dropped = true;
              emit(
                lost.reason === "turn_interrupted"
                  ? { kind: "turn_ended", outcome: "aborted" }
                  : {
                      kind: "turn_ended",
                      outcome: "failed",
                      failure: lost.failure ?? "unknown",
                      reason: lost.message ?? "the runtime dropped the prompt",
                    },
              );
              return;
            }
            if (late) return;
          }
          const d = driverEvent(e, session.id);
          if (d?.kind === "turn_ended" || d?.kind === "exited") open = false;
          if (d?.kind === "approval") asked.add(d.requestId);
          else if (d?.kind === "approval_answered") asked.delete(d.requestId);
          else if (d?.kind === "task_started") running.add(d.taskId);
          else if (d?.kind === "task_ended") running.delete(d.taskId);
          else if (d?.kind === "exited") {
            asked.clear();
            running.clear();
          }
          // A child session's usage is counted under its own id: each grows on its own.
          if (d)
            emit(
              d.kind === "usage"
                ? {
                    ...d,
                    session: e.sessionId === session.id ? id : e.sessionId,
                  }
                : d,
            );
          // What its sub-agents did, for observers.
          for (const x of subagentEvents(e, session.id, subs)) emit(x);
        },
        { cursor: { sessionId: session.id, afterSeq: -1 } },
      );
      current = { id, session, off };
    },
    events(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async steer(text, images, id) {
      const s = current?.session;
      if (!s?.steer) return false;
      const inputId = crypto.randomUUID();
      // Known before it is sent: what becomes of it can be told before the answer.
      const sent = {
        ...(id === undefined ? {} : { id }),
        taken: false,
        missed: false,
        lost: false,
      };
      steers.set(inputId, sent);
      try {
        const input = inputOf(
          text,
          images,
          s.capabilities?.images !== false,
          options.imagesText,
        );
        const r = await s.steer(input.text, {
          inputId,
          ...(input.images ? { images: input.images } : {}),
        });
        if (r.kind !== "accepted") {
          steers.delete(inputId);
          return false;
        }
        if (sent.lost) return false;
        Object.assign(sent, { taken: true, requestId: r.requestId });
        return true;
      } catch (e) {
        steers.delete(inputId);
        throw e;
      }
    },
    async abort() {
      await current?.session.abort();
    },
    get stopTask() {
      const s = current?.session;
      if (!s?.stopTask) return undefined;
      return async (taskId: string) =>
        (await s.stopTask?.(taskId))?.kind === "accepted";
    },
    async close() {
      detach();
      await options.engine.recycle(options.conversation, "restart");
    },
  };
}
