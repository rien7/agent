/**
 * Receipts: a write done in a turn is not done again when the turn is
 * resent after a restart (the model may not see what it already did, and
 * does it again). Within one turn, the same call (same tool, same input,
 * or the tool's own `callKey`) returns what it returned the first time.
 *
 * - Kept per agent in the kit's store, for the current turn only: a new
 *   turn's first write starts afresh, so the record stays small. Across
 *   turns, telling "the same piece of work" apart is the tool's business
 *   (an idempotency key of its own, its system's).
 * - A call left `started` by an earlier process (or one that timed out, was
 *   cancelled, or failed saying that it may have run) may or may not have taken effect: the model is told so
 *   once, to check before doing it again; the next call goes through.
 * - Reads, idempotent tools, dispatchers and `callKey: false` have none.
 * - `ctx.call.key` is the call's key, the same when it is done again: pass
 *   it to a system that takes idempotency keys, which then does it once.
 *
 * A held call run on its answer has a receipt of its own (`once`), beside the
 * held call: the turn it was made in may be long over.
 *
 * When the turn has to go on in a new session (the old one could not be
 * resumed), its opening lists what the turn already did (`source`).
 */

import type { Block, ContextSource } from "@rien7/agent-context/core";
import {
  fail,
  redact,
  resultText,
  summary,
  type Tool,
  type ToolContext,
  ToolFailure,
  type ToolResult,
} from "@rien7/agent-tools";
import { kitDefaults } from "./defaults.ts";
import { keySegment } from "./keys.ts";
import { dictOf, isObject, isString } from "./shape.ts";
import { checkKv } from "./stores.ts";
import type { KeyValue, TurnScope } from "./types.ts";

export interface Receipt {
  tool: string;
  /** The mount point it was for (`TurnScope.mount`). */
  mount?: string;
  /** The masked input, one line. */
  input: string;
  /** `unknown`: started and never finished (a restart, a timeout); `told`: the model was told so. */
  state: "started" | "done" | "unknown" | "told";
  at: string;
  /** The process that ran it. */
  by: string;
  /** For `done`: the result (without image parts); a big one only its text, cut (kitDefaults.receipts.resultChars). */
  result?: ToolResult;
}

interface TurnReceipts {
  turn: string;
  calls: Record<string, Receipt>;
}

const isReceipt = (v: unknown): v is Receipt =>
  isObject(v) &&
  [v.tool, v.input, v.at, v.by].every(isString) &&
  ["started", "done", "unknown", "told"].includes(v.state as string) &&
  (v.mount === undefined || isString(v.mount)) &&
  (v.result === undefined ||
    (isObject(v.result) && typeof v.result.ok === "boolean"));

const asReceipts = (v: unknown): TurnReceipts | null =>
  isObject(v) && isString(v.turn)
    ? { turn: v.turn, calls: dictOf(v.calls, isReceipt) }
    : null;

const stable = (v: unknown): string =>
  v === null || typeof v !== "object"
    ? (JSON.stringify(v) ?? "null")
    : Array.isArray(v)
      ? `[${v.map(stable).join(",")}]`
      : `{${Object.keys(v as object)
          .sort()
          .map(
            (k) =>
              `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`,
          )
          .join(",")}}`;

function hash(s: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  return ((h1 >>> 0).toString(36) + (h2 >>> 0).toString(36)).padStart(12, "0");
}

/** A failure that says the call may have taken effect all the same (`delivery`, of a call to a server). */
const mayHaveRun = (details: unknown) =>
  (details as { delivery?: unknown } | undefined)?.delivery === "may_have_run";

/** Whether calls of `tool` get receipts. */
export const hasReceipts = (tool: Tool<never>) =>
  tool.effect !== "read" &&
  !tool.idempotent &&
  !tool.dispatches &&
  tool.callKey !== false;

export interface Receipts {
  /** Run `tool` (already on its own scope) under a receipt. */
  run<S>(
    tool: Tool<S>,
    input: unknown,
    ctx: ToolContext<S>,
    turn: TurnScope,
  ): Promise<ToolResult>;
  /** What the turn already did, for a session opening during it. */
  source(turn: () => TurnScope | null): ContextSource;
  read(): Promise<TurnReceipts | null>;
  clear(): Promise<void>;
}

export function createReceipts(
  kv: KeyValue,
  options: {
    agent: string;
    now?: () => Date;
    instance?: string;
    /** What the model calls a mount point. Default: its id. */
    mountName?: (id: string) => string;
    /** Default: kitDefaults.receipts.resultChars. */
    resultChars?: number;
    /**
     * For one call run once, ever, whatever became of it: a failure is kept
     * too, a recorded result comes back as it was, and one cut off is never
     * run again.
     */
    once?: boolean;
  } = {
    agent: "",
  },
): Receipts {
  checkKv(kv);
  const now = options.now ?? (() => new Date());
  const resultChars = options.resultChars ?? kitDefaults.receipts.resultChars;
  /** What is kept of a done call's result: a turn's receipts are one record. */
  const kept = (result: ToolResult): ToolResult => {
    if (!result.ok) return result;
    const { parts: _parts, ...whole } = result;
    if ((JSON.stringify(whole)?.length ?? 0) <= resultChars) return whole;
    const text = resultText(whole);
    return {
      ok: true,
      value: null,
      text: `${text.slice(0, resultChars)}\n… (cut: ${text.length} characters in all)`,
    };
  };
  const instance =
    options.instance ??
    `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const KEY = "turn";
  let chain: Promise<unknown> = Promise.resolve();
  /** One change at a time, other processes' too; a record of another turn counts as empty. `f` may be called again. */
  const update = <T>(
    turn: string,
    f: (calls: Record<string, Receipt>) => T,
  ): Promise<T> => {
    const next = chain.then(async () => {
      let out: { is: T } | undefined;
      await kv.update(KEY, (v) => {
        const r = asReceipts(v);
        const calls = r?.turn === turn ? r.calls : dictOf(null, isReceipt);
        out = { is: f(calls) };
        // A single call's may be cleared before a cut-off run comes back.
        const none = options.once && Object.keys(calls).length === 0;
        return none ? undefined : { turn, calls };
      });
      return (out as { is: T }).is;
    });
    chain = next.catch(() => undefined);
    return next;
  };

  return {
    read: async () => asReceipts(await kv.get(KEY)),
    clear: () => {
      const next = chain.then(() => kv.put(KEY, undefined));
      chain = next.catch(() => undefined);
      return next;
    },

    async run(tool, input, ctx, turn) {
      const own = tool.callKey
        ? tool.callKey(input, ctx.scope)
        : hash(stable(input));
      const { mount } = turn;
      // The same call for two mount points is two.
      const id =
        mount === undefined
          ? `${tool.name}|${own}`
          : `${tool.name}@${keySegment(mount)}|${own}`;
      const key = `${options.agent}:${turn.turn}:${id}`;
      const run = () => tool.run(input, { ...ctx, call: { ...ctx.call, key } });
      type Seen = { go: true } | { go: false; result: ToolResult };
      const seen: Seen = await update(turn.turn, (calls): Seen => {
        const r = calls[id];
        const at = now().toISOString();
        const start = (): Seen => {
          calls[id] = {
            tool: tool.name,
            ...(mount === undefined ? {} : { mount }),
            input: summary(redact(tool.input, input), 120),
            state: "started",
            at,
            by: instance,
          };
          return { go: true };
        };
        if (!r || r.state === "told") return start();
        if (r.state === "done" && r.result)
          return {
            go: false,
            result: options.once ? r.result : replayed(r.result, r.at),
          };
        if (r.state === "started" && r.by === instance)
          return {
            go: false,
            result: fail("conflict", "the same call is running now"),
          };
        // Started by a process that is gone, or cut off: it may have happened.
        if (!options.once) r.state = "told";
        return {
          go: false,
          result: fail(
            "unavailable",
            `this call started at ${r.at} and its outcome was never recorded (a restart or a cut-off); it may have taken effect. Check with a read before doing it again${options.once ? "" : "; calling it again will run it"}.`,
            { details: { started: r.at } },
          ),
        };
      });
      if (!seen.go) return seen.result;
      let result: ToolResult;
      try {
        result = await run();
      } catch (e) {
        await update(turn.turn, (calls) => {
          const r = calls[id];
          if (!r || !options.once) {
            delete calls[id];
            return;
          }
          r.state = "done";
          r.result =
            e instanceof ToolFailure
              ? { ok: false, error: e.error }
              : fail("internal", e instanceof Error ? e.message : String(e));
        });
        throw e;
      }
      await update(turn.turn, (calls) => {
        const r = calls[id];
        if (!r) return;
        if (result.ok) {
          r.state = "done";
          r.result = kept(result);
        } else if (
          result.error.code === "timeout" ||
          result.error.code === "cancelled"
        )
          r.state = "unknown";
        else if (options.once) {
          r.state = "done";
          r.result = kept(result);
        } else if (mayHaveRun(result.error.details)) r.state = "unknown";
        else delete calls[id];
      }).catch(() => undefined);
      return result;
    },

    source(turn) {
      return {
        id: "receipts",
        async blocks(scope): Promise<readonly Block[]> {
          if (!scope.opening) return [];
          // Between turns, the one that goes on in the session being opened.
          const t = turn()?.turn ?? scope.opening.resend;
          const r = asReceipts(await kv.get(KEY));
          if (!t || !r || r.turn !== t) return [];
          const called = (c: Receipt) =>
            c.mount === undefined
              ? c.tool
              : `${c.tool} (${options.mountName?.(c.mount) ?? c.mount})`;
          const lines = Object.values(r.calls).map((c) =>
            c.state === "done"
              ? `✓ ${called(c)} ${c.input} → ${summary(c.result ? resultText(c.result) : "", 160)}`
              : `? ${called(c)} ${c.input} → started at ${c.at}, outcome never recorded: it may have taken effect`,
          );
          if (lines.length === 0) return [];
          return [
            {
              id: "receipts.turn",
              source: "receipts",
              delivery: "opening",
              standing: "record",
              priority: 30,
              attrs: { turn: t, calls: String(lines.length) },
              text: `This turn went on in a new session. Before that it already did:\n${lines.join("\n")}\nDo not do these again; a call marked ? may have taken effect, so check first.`,
            },
          ];
        },
      };
    },
  };
}

function replayed(result: ToolResult, at: string): ToolResult {
  const text = resultText(result);
  return {
    ...result,
    text: `This exact call already ran in this turn (at ${at}); it was not run again. Its result: ${text}`,
  } as ToolResult;
}
