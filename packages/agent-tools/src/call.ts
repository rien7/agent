/**
 * Running a call: validate the input, run the policies, run the handler
 * under a timeout and the caller's signal, measure the text the model will
 * read, report. Whatever happens comes back as a result; nothing throws.
 */

import { callClock } from "./clock.ts";
import type { ApplyHold, CallInfo, ToolPolicy, Verdict } from "./policy.ts";
import { maskTokens, redact, summary } from "./redact.ts";
import {
  type ErrorCode,
  fail,
  type Retry,
  resultText,
  ToolFailure,
  type ToolResult,
} from "./result.ts";
import {
  DEFAULT_MAX_CHARS,
  DEFAULT_TIMEOUT_MS,
  type Facts,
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
  /** The input as given, before the schema read it: what the same call is made with again. */
  raw: unknown;
  tool: Tool<S>;
  scope: S;
  reason: string;
  details?: unknown;
  /** No lasting grant answers it. */
  everyTime?: true;
  /** A lasting grant is for the tool with this alone (`Verdict`), and only one for it answers this. */
  onlyFor?: string;
  /** The hold wants the call run on an allowing answer. */
  apply?: ApplyHold;
  /** Another policy's hold on this very call was asked just before, and allowed. */
  further?: true;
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
      /** A failure's retry hint. */
      retry?: Retry;
      /** `invalid_input`: the paths that were wrong (no values). */
      issues?: string[];
      /** The policy that denied or held the call. */
      policy?: string;
      /** What the host's ask answered, when a hold was asked. */
      asked?: "allow" | "deny" | "pending";
      /** One masked line of what the model read. */
      summary: string;
      chars: number;
      /** Most characters the model may read (`maxChars`). */
      maxChars: number;
      /** The result was longer than `maxChars`: how long it was, and where it is kept whole (`Spill`). */
      cut?: { chars: number; at?: string };
      /** The tool's own facts about the call (`Tool.observe`). */
      facts?: Facts;
      ms: number;
      at: number;
    };

/**
 * Where the whole of a result too long for the model goes: the host keeps
 * `text` where the agent can read it (a file in its working directory, say)
 * and says where. Null, or a throw: it is not kept, and the model reads the
 * start alone.
 */
export type Spill<S> = (kept: {
  text: string;
  call: CallInfo;
  scope: S;
}) => Promise<string | null> | string | null;

export interface CallOptions<S> {
  scope: S;
  signal?: AbortSignal;
  callId?: string;
  parent?: string;
  policies?: readonly ToolPolicy<S>[];
  ask?: Ask<S>;
  onEvent?: (event: ToolEvent) => void;
  /** Where a result over `maxChars` is kept whole (`Spill`); absent: it is cut and not kept. */
  spill?: Spill<S>;
  now?: () => number;
  /** `ToolContext.pause` of the call this one is made in: that one's time stands still with its own. */
  pause?: () => () => void;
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

  let asked: "allow" | "deny" | "pending" | undefined;
  /** The policy that denied or held it. */
  let by: string | undefined;
  const maxChars = tool.maxChars ?? DEFAULT_MAX_CHARS;
  /** The call's own, once its input is checked. */
  let scope = o.scope;
  const result = await run();
  const text = resultText(result);
  const call: CallInfo = {
    id,
    tool: tool.name,
    ...(o.parent ? { parent: o.parent } : {}),
    input: masked,
  };
  // A call made inside another gives its result to that one, not to the
  // model: the outer call is the one cut.
  let cut: { chars: number; at?: string } | undefined;
  let final = result;
  let finalText = text;
  if (result.ok && !o.parent && text.length > maxChars) {
    let at: string | null = null;
    try {
      at = (await o.spill?.({ text, call, scope })) ?? null;
    } catch {
      // Not kept: the model reads the start alone.
    }
    finalText = cutText(text, maxChars, at);
    final = { ...result, text: finalText };
    cut = { chars: text.length, ...(at ? { at } : {}) };
  }
  for (const p of o.policies ?? []) {
    try {
      await p.after?.(call, tool, scope, final);
    } catch {
      // A failing observer does not change the outcome.
    }
  }
  if (o.onEvent) {
    let facts: Facts | undefined;
    try {
      facts = tool.observe?.(masked, final, scope);
    } catch {
      // A failing observe gives no facts.
    }
    const policy =
      !final.ok &&
      (final.error.code === "denied" || final.error.code === "held")
        ? by
        : undefined;
    o.onEvent({
      kind: "ended",
      id,
      ...(o.parent ? { parent: o.parent } : {}),
      tool: tool.name,
      outcome: final.ok ? "ok" : final.error.code,
      ...(final.ok ? {} : { retry: final.error.retry }),
      ...(!final.ok && final.error.issues
        ? { issues: final.error.issues.map((i) => i.path) }
        : {}),
      ...(policy ? { policy } : {}),
      ...(asked ? { asked } : {}),
      summary: summary(maskTokens(finalText), 120),
      chars: finalText.length,
      maxChars,
      ...(cut ? { cut } : {}),
      ...(facts ? { facts } : {}),
      ms: now() - started,
      at: now(),
    });
  }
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
    if (tool.scopeFor)
      try {
        scope = tool.scopeFor(checked.value, scope) as S;
      } catch (e) {
        return e instanceof ToolFailure
          ? { ok: false, error: e.error }
          : fail("internal", message(e));
      }

    const timeout = new AbortController();
    const signal = o.signal
      ? AbortSignal.any([o.signal, timeout.signal])
      : timeout.signal;
    // Every policy first: a deny anywhere wins over holds.
    const holds: { id: string; hold: Hold }[] = [];
    for (const p of tool.dispatches ? [] : (o.policies ?? [])) {
      let v: Awaited<ReturnType<NonNullable<ToolPolicy<S>["before"]>>>;
      try {
        v = p.before ? await p.before(call, tool, scope) : { allow: true };
      } catch (e) {
        return fail("internal", `policy ${p.id} failed: ${message(e)}`);
      }
      if ("deny" in v) {
        by = p.id;
        return fail("denied", v.deny, { details: { policy: p.id } });
      }
      if ("hold" in v) holds.push({ id: p.id, hold: v.hold });
    }
    for (const [i, { id: policy, hold }] of holds.entries()) {
      by = policy;
      if (!o.ask) return fail("held", hold.reason, { details: hold.details });
      let answer: AskAnswer;
      try {
        answer = await o.ask({
          call,
          raw,
          tool,
          scope,
          reason: hold.reason,
          ...(hold.details === undefined ? {} : { details: hold.details }),
          ...lasting(hold),
          ...(hold.apply ? { apply: hold.apply } : {}),
          ...(i > 0 ? { further: true as const } : {}),
          signal,
        });
      } catch (e) {
        return fail("unavailable", `asking failed: ${message(e)}`);
      }
      asked =
        answer === "allow" || answer === "deny" ? answer : ("pending" as const);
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
    const clock = callClock(ms, () => timeout.abort(new Error("timeout")));
    const pause = () => {
      const both = [o.pause?.(), clock.pause()];
      return () => {
        for (const resume of both) resume?.();
      };
    };
    const ctx: ToolContext<S> = {
      call: { id, tool: tool.name, ...(o.parent ? { parent: o.parent } : {}) },
      scope,
      signal,
      pause,
      invoke: async (inner, input) =>
        (
          await invoke(inner, input, {
            ...o,
            scope,
            signal,
            pause,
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
      clock.stop();
    }
  }
}

/** What a lasting grant may do for a hold. One that is limited, and does not say to what (also not with undefined), has none. */
const lasting = (hold: Hold): { everyTime?: true; onlyFor?: string } =>
  hold.everyTime || ("onlyFor" in hold && !hold.onlyFor)
    ? { everyTime: true }
    : hold.onlyFor
      ? { onlyFor: hold.onlyFor }
      : {};

/**
 * The start of `text` and what became of the rest, in at most `max`
 * characters: cut at a line's end when one is near, never inside a pair of
 * UTF-16 halves.
 */
export function cutText(text: string, max: number, at: string | null): string {
  const note = (shown: number) =>
    at
      ? `\n\n[cut: the result is ${text.length} characters; the first ${shown} are above. The whole of it is in ${at}: read the rest from there, in parts or by searching it.]`
      : `\n\n[cut: the result is ${text.length} characters; the first ${shown} are above, the rest is not kept. Ask for less (a narrower query, a smaller limit, a page) to see it.]`;
  // The note's own length, with the count it will carry.
  const room = Math.max(0, max - note(max).length);
  let end = room;
  const line = text.lastIndexOf("\n", end);
  if (line > room * 0.9) end = line;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}${note(end)}`;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
