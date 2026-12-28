/**
 * The driver over oar: follows the conversation's current session as the
 * context engine opens and recycles it (`engine.session`, then the host's
 * `live`), reads the root agent's events, steers and aborts. Nothing here
 * names a runtime: whether it can steer is whether the session has `steer`.
 *
 * On binding to a new session the driver replays that session's retained
 * events first, so a turn that ended before the bind is not missed.
 *
 * A turn the runtime runs without a send of ours shows as `turn_active`
 * while no turn is open: the driver reports it as `runtime_turn`.
 *
 * A runtime whose sub-agents are sessions of their own (codex child threads)
 * reports their records in the same stream, under the child's `sessionId`
 * and with `agentPath` `[]`. Only the root session's facts are the run's: a
 * child's turn ending is not ours. Its usage still counts (under its own
 * session, so the run adds what it grew), and so do its approval requests
 * (someone has to answer them) and the process exiting.
 */

import type { Event, Session } from "@botiverse/oar";
import type { Driver, DriverEvent, Tokens } from "@rien7/agent-run";

export interface OarDriverOptions {
  engine: {
    session(conversation: string): Promise<string | null>;
    recycle(
      conversation: string,
      reason: "switch" | "restart",
    ): Promise<unknown>;
  };
  /** The live session by id (`oarHost(...).live`). */
  live: (session: string) => Session | undefined;
  conversation: string;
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
      return t ? { kind: "usage", tokens: tokensOf(t) } : { kind: "activity" };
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
    case "turn_started":
    case "control_rejected":
      return null;
    default:
      return { kind: "activity" };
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
  const detach = () => {
    current?.off();
    current = null;
  };
  return {
    async bind() {
      const id = await options.engine.session(options.conversation);
      if (id === current?.id) return;
      detach();
      if (!id) return;
      const session = options.live(id);
      if (!session) return;
      // Whether a turn is open in this session: ours from its prompt, else the runtime's own.
      let open = false;
      const off = session.events(
        (e) => {
          if (e.agentPath.length === 0 && e.sessionId === session.id) {
            if (e.kind === "turn_started") open = true;
            else if (e.kind === "turn_active" && !open) {
              open = true;
              emit({ kind: "runtime_turn" });
            }
          }
          const d = driverEvent(e, session.id);
          if (d?.kind === "turn_ended" || d?.kind === "exited") open = false;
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
        },
        { cursor: { sessionId: session.id, afterSeq: -1 } },
      );
      current = { id, session, off };
    },
    events(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async steer(text, images) {
      const s = current?.session;
      if (!s?.steer) return false;
      const r = await s.steer(text, images?.length ? { images } : undefined);
      return r.kind === "accepted";
    },
    async abort() {
      await current?.session.abort();
    },
    async close() {
      detach();
      await options.engine.recycle(options.conversation, "restart");
    },
  };
}
