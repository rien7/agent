/**
 * Tools whose work outlasts a call: the call returns a receipt at once,
 * the work goes on, and its result is written into the turn's stream as a
 * system member, so it wakes the agent like any entry. Nothing waits on a
 * call; nothing is a second way in.
 *
 * A job is aborted when the agent closes or past `jobTimeoutMs`; either
 * way its outcome is written. The work does not survive a restart, but the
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
import { postAs } from "./post.ts";
import type { PluginContext, ToolSet, TurnScope } from "./types.ts";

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

let n = 0;

export function asyncTool<Sh extends Shape>(
  ctx: PluginContext,
  spec: AsyncToolSpec<Sh>,
): ToolSet<TurnScope> {
  const author: Member = spec.author ?? { ...kitDefaults.asyncTool.author };
  const newId =
    spec.id ?? (() => `job-${Date.now().toString(36)}${(++n).toString(36)}`);
  const limit = spec.jobTimeoutMs ?? kitDefaults.asyncTool.jobTimeoutMs;
  const kv = ctx.kv(`jobs/${spec.name}`);
  type Running = Record<string, { stream: string; at: string }>;
  // One update at a time to the record of running jobs; first, the jobs a
  // previous process left: they were interrupted.
  let chain: Promise<unknown> = Promise.resolve();
  const update = (f: (r: Running) => Running | Promise<Running>) => {
    const next = chain.then(async () => {
      const r = ((await kv.get("running")) as Running | undefined) ?? {};
      await kv.put("running", await f(r));
    });
    chain = next.catch(() => undefined);
    return next;
  };
  void update(async (left) => {
    for (const [id, job] of Object.entries(left))
      await report(
        id,
        job.stream,
        fail("unavailable", "the job was interrupted by a restart"),
      );
    return {};
  });

  /** Write a job's outcome; a second outcome for the same job is dropped. */
  const report = (id: string, stream: string, result: ToolResult) =>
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
        },
      },
      `job:${id}`,
    ).catch(() => undefined);

  async function work(id: string, input: InferShape<Sh>, turn: TurnScope) {
    const stream = turn.stream as string;
    const timeout = AbortSignal.timeout(limit);
    const signal = AbortSignal.any([ctx.signal, timeout]);
    let result: ToolResult;
    try {
      result = await spec.run(input, { id, turn, signal });
    } catch (e) {
      result = fail("internal", e instanceof Error ? e.message : String(e));
    }
    if (timeout.aborted)
      result = fail("timeout", `the job took longer than ${limit} ms`);
    else if (ctx.signal.aborted)
      result = fail("cancelled", "the job was stopped when the agent closed");
    await report(id, stream, result);
    ctx.work(id, null);
    await update((r) => {
      delete r[id];
      return r;
    }).catch(() => undefined);
  }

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
      const turn = { ...c.scope };
      ctx.work(id, {
        tool: spec.name,
        ...(spec.title ? { title: spec.title } : {}),
        stream,
      });
      void update((r) => ({
        ...r,
        [id]: { stream, at: new Date().toISOString() },
      }))
        .catch(() => undefined)
        .then(() => work(id, input, turn));
      return ok(
        { job: id, status: "started" },
        `started ${id}; its result will arrive in this stream as a message from ${author.name ?? author.id}`,
      );
    },
  });
  return { tools: [tool], scope: (t) => t };
}
