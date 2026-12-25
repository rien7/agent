/**
 * The driver port: the few things a run needs from the runtime session of
 * its conversation. The context engine opens, resumes and recycles that
 * session; the driver follows whichever is current (`bind`) and reports
 * what the runtime says, root agent only.
 *
 * Every driver must pass `driverContract` (`/testkit`).
 */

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
  | { kind: "exited"; reason?: string };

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
