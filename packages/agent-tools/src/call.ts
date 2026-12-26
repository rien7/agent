/**
 * Running a call: validate the input, run the policies, run the handler
 * under a timeout and the caller's signal, measure the text the model will
 * read, report. Whatever happens comes back as a result; nothing throws.
 */

import type { CallInfo, ToolPolicy, Verdict } from "./policy.ts";
import { maskTokens, redact, summary } from "./redact.ts";
import {
  type ErrorCode,
  fail,
  resultText,
  ToolFailure,
  type ToolResult,
} from "./result.ts";
import {
  DEFAULT_MAX_CHARS,
  DEFAULT_TIMEOUT_MS,
  type Tool,
  type ToolContext,
} from "./tool.ts";

/**
 * The host's answer to a held call: allow or deny now, or pending (the call
 * fails `held`; call again later). `{ pending }` says what the model reads
 * instead of the hold's reason.
 */
export type AskAnswer = "allow" | "deny" | "pending" | { pending: string };

export type Ask<S> = (request: {
  call: CallInfo;
  tool: Tool<S>;
  scope: S;
  reason: string;
  details?: unknown;
  /** No lasting grant answers it. */
  everyTime?: true;
  signal: AbortSignal;
}) => Promise<AskAnswer>;

export type ToolEvent =
  | {
      kind: "started";
      id: string;
      parent?: string;
      tool: string;
      title?: string;
      /** Masked (`redact`). */
      input: unknown;
      detail: string;
      at: number;
    }
  | {
      kind: "ended";
      id: string;
      parent?: string;
      tool: string;
      outcome: "ok" | ErrorCode;
      /** One masked line of what the model read. */
      summary: string;
      chars: number;
      ms: number;
      at: number;
    };

export interface CallOptions<S> {
  scope: S;
  signal?: AbortSignal;
  callId?: string;
  parent?: string;
  policies?: readonly ToolPolicy<S>[];
  ask?: Ask<S>;
  onEvent?: (event: ToolEvent) => void;
  now?: () => number;
}

export interface CallOutcome {
  result: ToolResult;
  /** What the model reads. */
  text: string;
}

type Hold = Extract<Verdict, { hold: unknown }>["hold"];

let seq = 0;
const newId = () => `call-${Date.now().toString(36)}-${(seq++).toString(36)}`;

export async function invoke<S>(
  tool: Tool<S>,
  raw: unknown,
  o: CallOptions<S>,
): Promise<CallOutcome> {
  const now = o.now ?? Date.now;
  const id = o.callId ?? newId();
  const started = now();
  const masked = redact(tool.input, raw);
  o.onEvent?.({
    kind: "started",
    id,
    ...(o.parent ? { parent: o.parent } : {}),
    tool: tool.name,
    ...(tool.title ? { title: tool.title } : {}),
    input: masked,
    detail: summary(masked, 60),
    at: started,
  });

  const result = await run();
  const text = resultText(result);
  const final =
    result.ok && text.length > (tool.maxChars ?? DEFAULT_MAX_CHARS)
      ? fail(
          "too_large",
          `the result is ${text.length} characters, over ${tool.maxChars ?? DEFAULT_MAX_CHARS}; ask for less (a narrower query, a smaller limit, a page)`,
          {
            details: {
              chars: text.length,
              max: tool.maxChars ?? DEFAULT_MAX_CHARS,
            },
          },
        )
      : result;
  const finalText = final === result ? text : resultText(final);
  const call: CallInfo = {
    id,
    tool: tool.name,
    ...(o.parent ? { parent: o.parent } : {}),
    input: masked,
  };
  for (const p of o.policies ?? []) {
    try {
      await p.after?.(call, tool, o.scope, final);
    } catch {
      // A failing observer does not change the outcome.
    }
  }
  o.onEvent?.({
    kind: "ended",
    id,
    ...(o.parent ? { parent: o.parent } : {}),
    tool: tool.name,
    outcome: final.ok ? "ok" : final.error.code,
    summary: summary(maskTokens(finalText), 120),
    chars: finalText.length,
    ms: now() - started,
    at: now(),
  });
  return { result: final, text: finalText };

  async function run(): Promise<ToolResult> {
    if (o.signal?.aborted) return fail("cancelled", "the call was cancelled");
    const checked = tool.input.check(raw);
    if (!checked.ok)
      return fail(
        "invalid_input",
        "the input does not match the tool's schema",
        { issues: checked.issues },
      );
    const call: CallInfo = {
      id,
      tool: tool.name,
      ...(o.parent ? { parent: o.parent } : {}),
      input: checked.value,
    };

    const timeout = new AbortController();
    const signal = o.signal
      ? AbortSignal.any([o.signal, timeout.signal])
      : timeout.signal;
    // Every policy first: a deny anywhere wins over holds.
    const holds: { id: string; hold: Hold }[] = [];
    for (const p of tool.dispatches ? [] : (o.policies ?? [])) {
      let v: Awaited<ReturnType<NonNullable<ToolPolicy<S>["before"]>>>;
      try {
        v = p.before ? await p.before(call, tool, o.scope) : { allow: true };
      } catch (e) {
        return fail("internal", `policy ${p.id} failed: ${message(e)}`);
      }
      if ("deny" in v)
        return fail("denied", v.deny, { details: { policy: p.id } });
      if ("hold" in v) holds.push({ id: p.id, hold: v.hold });
    }
    for (const { id: policy, hold } of holds) {
      if (!o.ask) return fail("held", hold.reason, { details: hold.details });
      let answer: AskAnswer;
      try {
        answer = await o.ask({
          call,
          tool,
          scope: o.scope,
          reason: hold.reason,
          ...(hold.details === undefined ? {} : { details: hold.details }),
          ...(hold.everyTime ? { everyTime: true as const } : {}),
          signal,
        });
      } catch (e) {
        return fail("unavailable", `asking failed: ${message(e)}`);
      }
      if (answer === "deny")
        return fail("denied", "the call was declined", {
          details: { policy },
        });
      if (answer === "pending")
        return fail("held", hold.reason, { details: hold.details });
      if (typeof answer === "object")
        return fail("held", answer.pending, { details: hold.details });
    }

    const ms = tool.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const timer = setTimeout(() => timeout.abort(new Error("timeout")), ms);
    const ctx: ToolContext<S> = {
      call: { id, tool: tool.name, ...(o.parent ? { parent: o.parent } : {}) },
      scope: o.scope,
      signal,
      invoke: async (inner, input) =>
        (
          await invoke(inner, input, {
            ...o,
            signal,
            parent: id,
            callId: `${id}.${(seq++).toString(36)}`,
          })
        ).result,
    };
    try {
      const aborted = new Promise<ToolResult>((resolve) => {
        const done = () =>
          resolve(
            timeout.signal.aborted
              ? fail("timeout", `the call took longer than ${ms} ms`)
              : fail("cancelled", "the call was cancelled"),
          );
        if (signal.aborted) done();
        else signal.addEventListener("abort", done, { once: true });
      });
      return await Promise.race([
        Promise.resolve().then(() => tool.run(checked.value, ctx)),
        aborted,
      ]);
    } catch (e) {
      if (e instanceof ToolFailure) return { ok: false, error: e.error };
      return fail("internal", message(e));
    } finally {
      clearTimeout(timer);
    }
  }
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
