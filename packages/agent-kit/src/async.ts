/**
 * Tools whose work outlasts a call: the call returns a receipt at once,
 * the work goes on, and its result is written into the turn's stream as a
 * system member, so it wakes the agent like any entry. Nothing waits on a
 * call; nothing is a second way in.
 *
 * A job is aborted when the agent closes, past `jobTimeoutMs`, or when
 * someone cancels it (`Agent.cancel`); each way its outcome is written: for
 * a cancel at once, with who did it. The work does not survive a restart, but the
 * job's record does (in the plugin's kv): the next start writes that it was
 * interrupted, so the agent is not left waiting.
 */

import type { Member } from "@rien7/agent-inbox";
import {
  defineTool,
  type Effect,
  fail,
  type InferShape,
  type ObjectSchema,
  ok,
  resultText,
  type Shape,
  type ToolResult,
} from "@rien7/agent-tools";
import { kitDefaults } from "./defaults.ts";
import { keySegment } from "./keys.ts";
import { postAs } from "./post.ts";
import { dictOf, isObject, isString } from "./shape.ts";
import type { CancelWork, PluginContext, ToolSet, TurnScope } from "./types.ts";

export interface AsyncToolSpec<Sh extends Shape> {
  name: string;
  title?: string;
  description: string;
  input: ObjectSchema<InferShape<Sh>, Sh>;
  effect: Effect;
  external?: boolean;
  /** Most a job may take. Default: kitDefaults.asyncTool.jobTimeoutMs. */
  jobTimeoutMs?: number;
  run(
    input: InferShape<Sh>,
    job: { id: string; turn: TurnScope; signal: AbortSignal },
  ): Promise<ToolResult>;
  /** Who writes results. Default: kitDefaults.asyncTool.author. */
  author?: Member;
  id?: () => string;
}

/** A job in this process. */
interface Job {
  id: string;
  turn: TurnScope;
  /** Aborted by a cancel. */
  ctrl: AbortController;
  /** Aborts for any reason. */
  signal: AbortSignal;
  /** Its outcome, once there is one: the first stands. */
  outcome?: { result: ToolResult; cancelled?: true; by?: string };
}

let n = 0;

export function asyncTool<Sh extends Shape>(
  ctx: PluginContext,
  spec: AsyncToolSpec<Sh>,
): ToolSet<TurnScope> {
  const author: Member = spec.author ?? { ...kitDefaults.asyncTool.author };
  const newId =
    spec.id ?? (() => `job-${Date.now().toString(36)}${(++n).toString(36)}`);
  const limit = spec.jobTimeoutMs ?? kitDefaults.asyncTool.jobTimeoutMs;
  const kv = ctx.kv(`jobs/${keySegment(spec.name)}`);
  type Running = Record<string, { stream: string; at: string }>;
  const isJob = (v: unknown): v is Running[string] =>
    isObject(v) && isString(v.stream) && isString(v.at);
  // One update at a time to the record of running jobs; first, the jobs a
  // previous process left: they were interrupted.
  let chain: Promise<unknown> = Promise.resolve();
  const inTurn = (f: () => Promise<unknown>) => {
    const next = chain.then(f);
    chain = next.catch(() => undefined);
    return next;
  };
  const update = (f: (r: Running) => Running) =>
    inTurn(() => kv.update("running", (v) => f(dictOf(v, isJob))));
  void inTurn(async () => {
    const left = Object.entries(dictOf(await kv.get("running"), isJob));
    for (const [id, job] of left)
      await report(
        id,
        job.stream,
        fail("unavailable", "the job was interrupted by a restart"),
      );
    if (left.length > 0)
      await kv.update("running", (v) => {
        const r = dictOf(v, isJob);
        for (const [id] of left) delete r[id];
        return r;
      });
  }).catch(() => undefined);

  /** Write a job's outcome; a second outcome for the same job is dropped. */
  const write = (id: string, stream: string, result: ToolResult, by?: string) =>
    postAs(
      ctx.inbox,
      stream,
      author,
      {
        text: `${spec.name} ${id}: ${resultText(result)}`,
        data: {
          job: id,
          tool: spec.name,
          ok: result.ok,
          ...(result.ok ? {} : { error: result.error.code }),
          ...(by === undefined ? {} : { by }),
        },
      },
      `job:${id}`,
    );
  const report = (...a: Parameters<typeof write>) =>
    write(...a).catch(() => undefined);

  async function work(job: Job, input: InferShape<Sh>) {
    const { id, turn } = job;
    const timeout = AbortSignal.timeout(limit);
    job.signal = AbortSignal.any([job.signal, timeout]);
    let result: ToolResult | undefined;
    try {
      // Cancelled before it began: it never does.
      if (!job.outcome)
        result = await spec.run(input, { id, turn, signal: job.signal });
    } catch (e) {
      result = fail("internal", e instanceof Error ? e.message : String(e));
    }
    if (timeout.aborted)
      result = fail("timeout", `the job took longer than ${limit} ms`);
    else if (ctx.signal.aborted)
      result = fail("cancelled", "the job was stopped when the agent closed");
    job.outcome ??= { result: result as ToolResult };
    // One that was cancelled is written already, unless that failed.
    await report(id, turn.stream as string, job.outcome.result, job.outcome.by);
    ctx.work(id, null);
    await update((r) => {
      delete r[id];
      return r;
    }).catch(() => undefined);
  }

  /** What is written is what the host is told: once cancelled, whatever the job still returns is dropped. */
  const cancelling =
    (job: Job): CancelWork =>
    async ({ by, reason }) => {
      // Cancelled, and not written then: written now, as it was.
      if (!job.outcome?.cancelled) {
        if (job.outcome || job.signal.aborted) return false;
        job.outcome = {
          result: fail(
            "cancelled",
            `the job was cancelled${by === undefined ? "" : ` by ${by}`}${reason ? `: ${reason}` : ""}`,
          ),
          cancelled: true,
          ...(by === undefined ? {} : { by }),
        };
        job.ctrl.abort();
      }
      await write(
        job.id,
        job.turn.stream as string,
        job.outcome.result,
        job.outcome.by,
      );
      return true;
    };

  const tool = defineTool<Sh, TurnScope>({
    name: spec.name,
    ...(spec.title ? { title: spec.title } : {}),
    description: spec.description,
    input: spec.input,
    effect: spec.effect,
    ...(spec.external ? { external: true } : {}),
    run: (input, c) => {
      if (c.scope.stream === undefined)
        return fail("unavailable", "this turn has no stream for the result");
      const id = newId();
      const stream = c.scope.stream;
      const ctrl = new AbortController();
      const job: Job = {
        id,
        turn: { ...c.scope },
        ctrl,
        signal: AbortSignal.any([ctx.signal, ctrl.signal]),
      };
      ctx.work(
        id,
        {
          tool: spec.name,
          ...(spec.title ? { title: spec.title } : {}),
          stream,
        },
        cancelling(job),
      );
      const at = new Date().toISOString();
      void update((r) => {
        r[id] = { stream, at };
        return r;
      })
        .catch(() => undefined)
        .then(() => work(job, input));
      return ok(
        { job: id, status: "started" },
        `started ${id}; its result will arrive in this stream as a message from ${author.name ?? author.id}`,
      );
    },
  });
  return { tools: [tool], scope: (t) => t };
}
