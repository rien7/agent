import { BridgeError } from "@rien7/agent-inbox/bridges";

/**
 * - `disconnected`: the account no longer works; someone has to sign in again.
 * - `window_closed`: the platform lets the bot write only after they did
 *   (again); it can go once they have.
 * - `refused`: the platform does not take this message.
 * - `unavailable`: the platform cannot be reached, or asks for patience: the
 *   only one that is retried.
 */
export type MessengerErrorCode =
  | "disconnected"
  | "window_closed"
  | "refused"
  | "unavailable";

/**
 * A messenger did not do what it was asked. The message starts with the code
 * (`window_closed: …`), so it can be told from a delivery's `reason`, which
 * is all the record keeps.
 */
export class MessengerError extends BridgeError {
  readonly code: MessengerErrorCode;
  constructor(
    code: MessengerErrorCode,
    message: string,
    options: { retryAfterMs?: number } = {},
  ) {
    super(`${code}: ${message}`, {
      retryable: code === "unavailable",
      ...options,
    });
    this.name = "MessengerError";
    this.code = code;
  }
}

export const said = (e: unknown) =>
  e instanceof Error ? e.message : String(e);

/** The platform does not take what it was given; anything else is not about the message. */
export const isRefusal = (e: unknown): e is MessengerError =>
  e instanceof MessengerError && e.code === "refused";
