/**
 * The driver port: the few things a run needs from the runtime session of
 * its conversation. The context engine opens, resumes and recycles that
 * session; the driver follows whichever is current (`bind`) and reports
 * what the runtime says: the root agent's facts, and (for observers) what
 * its sub-agents did.
 *
 * Every driver must pass `driverContract` (`/testkit`).
 */

/** Token counts, as oar's `TokenTotals`. */
export interface Tokens {
  /** All input, cache reads and writes included. */
  input: number;
  output: number;
  reasoning?: number;
  cacheRead?: number;
  cacheWrite?: number;
  /**
   * What they cost in US dollars, as the runtime prices them (0: it says they
   * cost nothing). Absent: it reported no price. oar reports none.
   */
  cost?: number;
}

/** One thing a sub-agent did. Times are epoch milliseconds. */
export type SubagentEvent =
  /** It started, or took up work again: its kind, its task's title, its model, as the runtime says. */
  | {
      kind: "started";
      at: number;
      type?: string;
      title?: string;
      model?: string;
    }
  /** Its task settled. */
  | {
      kind: "ended";
      at: number;
      status: "completed" | "failed" | "stopped";
      summary?: string;
    }
  | {
      kind: "tool_started";
      at: number;
      callId: string;
      tool: string;
      input?: string;
    }
  | { kind: "tool_ended"; at: number; callId: string; failed: boolean }
  | { kind: "text"; at: number; text: string }
  | { kind: "model"; at: number; model: string }
  /** A turn of its own ended (a sub-agent that is a session of its own). */
  | { kind: "turn_ended"; at: number; outcome: string };

export type DriverEvent =
  /**
   * Anything the root agent did: text, a tool call, usage. Keeps the watchdog
   * quiet. `output`: it came from the model (words, thinking, a tool call), so
   * the first one says how long the turn waited for it.
   */
  | { kind: "activity"; output?: true }
  | {
      kind: "turn_ended";
      outcome: "completed" | "aborted" | "failed";
      /** A failed turn's class (oar's `FailureClass`: `rate_limited`, `auth`…). */
      failure?: string;
      reason?: string;
    }
  /** The runtime asks the application something (an approval, a question). */
  | { kind: "approval"; requestId: string; type: string }
  /**
   * A steer the runtime took (`steer` answered true) never got to the model:
   * the runtime dropped it, or the turn it was meant for ended without it.
   * `id`: the one it was steered with. It may come after that turn's end.
   */
  | { kind: "steer_dropped"; id: string }
  /** Answered, or withdrawn; a driver that leaves a session says it for what that session still asked. */
  | { kind: "approval_answered"; requestId: string }
  /** The runtime process ended by itself; not said of a session its host closed while no turn ran (a refresh, a recycle). */
  | { kind: "exited"; reason?: string }
  /**
   * What the session has used: a running total since it was opened here.
   * `session` tells totals of different sessions apart (each counts from 0).
   * `own`: the root agent's own part, when `tokens` covers more (sub-agents
   * the runtime does not attribute one by one); also a running total.
   */
  | { kind: "usage"; tokens: Tokens; session?: string; own?: Tokens }
  /**
   * What a sub-agent of the root agent did, for observers (the run takes it
   * as activity). `agent` names it for as long as it lives: a child
   * session's id, or its path in the session. `call` is the tool call that
   * started it, made by `parent` (another sub-agent; absent: the root).
   */
  | {
      kind: "subagent";
      agent: string;
      call?: string;
      parent?: string;
      event: SubagentEvent;
    }
  /**
   * One model call of the root agent, when the runtime reports calls one by
   * one (optional: a runtime that only reports running totals sends none).
   * Like `activity`, it keeps the watchdog quiet; usage still counts through
   * `usage`.
   */
  | {
      kind: "model";
      /** The model as the provider named it. */
      model?: string;
      provider?: string;
      /** This call's tokens (not a running total). */
      tokens?: Tokens;
      /** When the call began, epoch milliseconds. */
      startedAt?: number;
      /** From the call's first event to its last. */
      ms?: number;
      /** How the call ended, as the runtime says (`stop`, `toolUse`, `length`…). */
      stop?: string;
      error?: string;
      /** The call's output text (its words, thinking and tool calls), for observers that keep content. */
      output?: string;
    }
  /** The runtime began a turn of its own, without a send (its background work came back, say). */
  | { kind: "runtime_turn" }
  /** Background work the runtime runs beside the turn that started it (a shell command, a sub-agent). */
  | { kind: "task_started"; taskId: string; type?: string; title?: string }
  /** `lost`: the session it ran in is gone; a driver that leaves a session says it for what still ran there. */
  | {
      kind: "task_ended";
      taskId: string;
      status: "completed" | "failed" | "stopped" | "lost";
      summary?: string;
    };

export interface Driver {
  /**
   * Follow the conversation's current session (called before and after each
   * send). A session resumed under the same id (a refresh) is another one:
   * tell them apart by the live session, not by its id.
   */
  bind(): Promise<void>;
  events(listener: (event: DriverEvent) => void): () => void;
  /**
   * Put text into the running turn; false when the runtime cannot or did not
   * take it. With an `id`, a driver that can tell reports a steer that was
   * taken and then lost as `steer_dropped`. It settles while the runtime
   * lives: until then the turn gets no other text, also when it is sent
   * again. With the runtime gone (`exited`, `close`) it counts as not taken.
   */
  steer(
    text: string,
    images?: readonly { path: string; mediaType?: string }[],
    id?: string,
  ): Promise<boolean>;
  /** Stop the running turn; it ends `aborted`. */
  abort(): Promise<void>;
  /**
   * Ask the runtime to stop one background task; false when it did not agree
   * to. That it stopped comes as `task_ended`. Absent: this session's runtime
   * has no way to (read it each time: it can change with the session).
   */
  readonly stopTask?: ((taskId: string) => Promise<boolean>) | undefined;
  /** Replace the session (a runtime that ignores abort, or exited). */
  close(): Promise<void>;
}
