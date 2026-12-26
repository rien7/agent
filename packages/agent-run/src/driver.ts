/**
 * The driver port: the few things a run needs from the runtime session of
 * its conversation. The context engine opens, resumes and recycles that
 * session; the driver follows whichever is current (`bind`) and reports
 * what the runtime says, root agent only.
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
}

export type DriverEvent =
  /** Anything the root agent did: text, a tool call, usage. Keeps the watchdog quiet. */
  | { kind: "activity" }
  | {
      kind: "turn_ended";
      outcome: "completed" | "aborted" | "failed";
      /** A failed turn's class (oar's `FailureClass`: `rate_limited`, `auth`…). */
      failure?: string;
      reason?: string;
    }
  /** The runtime asks the application something (an approval, a question). */
  | { kind: "approval"; requestId: string; type: string }
  | { kind: "approval_answered"; requestId: string }
  /** The runtime process ended. */
  | { kind: "exited"; reason?: string }
  /**
   * What the session has used: a running total since it was opened here.
   * `session` tells totals of different sessions apart (each counts from 0).
   */
  | { kind: "usage"; tokens: Tokens; session?: string }
  /** The runtime began a turn of its own, without a send (its background work came back, say). */
  | { kind: "runtime_turn" }
  /** Background work the runtime runs beside the turn that started it (a shell command, a sub-agent). */
  | { kind: "task_started"; taskId: string; type?: string; title?: string }
  | {
      kind: "task_ended";
      taskId: string;
      status: "completed" | "failed" | "stopped";
      summary?: string;
    };

export interface Driver {
  /** Follow the conversation's current session (called before and after each send). */
  bind(): Promise<void>;
  events(listener: (event: DriverEvent) => void): () => void;
  /** Put text into the running turn; false when the runtime cannot or did not take it. */
  steer(
    text: string,
    images?: readonly { path: string; mediaType?: string }[],
  ): Promise<boolean>;
  /** Stop the running turn; it ends `aborted`. */
  abort(): Promise<void>;
  /** Replace the session (a runtime that ignores abort, or exited). */
  close(): Promise<void>;
}
