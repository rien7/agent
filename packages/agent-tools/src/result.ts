/**
 * What a call returns. Errors are values with a code and whether calling
 * again can help (`retry`), so a model is told structurally instead of by
 * prose in a description:
 * - `fix_input`: the call was wrong; change it and call again;
 * - `later`: nothing was wrong with the call; it may work later (a timeout,
 *   a held call, a dependency down);
 * - `never`: calling again will not help.
 *
 * Pure: no IO.
 */

import type { Issue } from "./schema.ts";

export type ErrorCode =
  | "invalid_input"
  | "not_found"
  | "denied"
  /** Waiting for someone's answer (a confirmation): call again once answered. */
  | "held"
  | "conflict"
  | "unavailable"
  | "timeout"
  | "cancelled"
  | "too_large"
  | "internal";

export type Retry = "fix_input" | "later" | "never";

export interface ToolError {
  code: ErrorCode;
  message: string;
  retry: Retry;
  /** `invalid_input` only: what was wrong, by path. */
  issues?: Issue[];
  details?: unknown;
}

/** Content beside the text a model reads: an image (a screenshot, a chart), as base64. */
export type ToolPart = { kind: "image"; data: string; mediaType: string };

export type ToolResult<T = unknown> =
  | {
      ok: true;
      value: T;
      /** What the model reads; default: the value as JSON. */
      text?: string;
      /** Shown with the text where the transport can carry them; not counted against `maxChars`. */
      parts?: readonly ToolPart[];
    }
  | { ok: false; error: ToolError };

const RETRY: Record<ErrorCode, Retry> = {
  invalid_input: "fix_input",
  not_found: "fix_input",
  denied: "never",
  held: "later",
  conflict: "fix_input",
  unavailable: "later",
  timeout: "later",
  cancelled: "never",
  too_large: "fix_input",
  internal: "never",
};

export function ok<T>(
  value: T,
  text?: string,
  parts?: readonly ToolPart[],
): ToolResult<T> {
  return {
    ok: true,
    value,
    ...(text === undefined ? {} : { text }),
    ...(parts?.length ? { parts } : {}),
  };
}

export function fail(
  code: ErrorCode,
  message: string,
  extra: { retry?: Retry; details?: unknown; issues?: Issue[] } = {},
): ToolResult<never> {
  const error: ToolError = { code, message, retry: extra.retry ?? RETRY[code] };
  if (extra.issues) error.issues = extra.issues;
  if (extra.details !== undefined) error.details = extra.details;
  return { ok: false, error };
}

/** Thrown from a handler to fail with a code; anything else thrown is `internal`. */
export class ToolFailure extends Error {
  readonly error: ToolError;
  constructor(
    code: ErrorCode,
    message: string,
    extra: { retry?: Retry; details?: unknown } = {},
  ) {
    super(message);
    this.error = (
      fail(code, message, extra) as { ok: false; error: ToolError }
    ).error;
  }
}

/** What the model reads for a result. */
export function resultText(result: ToolResult): string {
  if (!result.ok) return JSON.stringify({ error: result.error });
  if (result.text !== undefined) return result.text;
  return typeof result.value === "string"
    ? result.value
    : JSON.stringify(result.value ?? null);
}
