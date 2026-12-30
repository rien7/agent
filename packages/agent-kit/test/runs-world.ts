/** An agent with several runs, for the tests of what each of them has. */

import {
  type Attachment,
  createInbox,
  createMemoryStore,
  type Inbox,
  type Stream,
} from "@rien7/agent-inbox";
import {
  type AgentEvent,
  type AgentOptions,
  createAgent,
  type RunLife,
  type RunSpec,
} from "../src/index.ts";
import { type ScriptedAdapter, scriptedAdapter } from "../src/testing.ts";

export const until = async (
  cond: () => boolean | Promise<boolean>,
  what: string,
  ms = 2_000,
) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};
export const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const fast = {
  wake: { quietMs: 5, maxWaitMs: 20 },
  run: { noticeMs: 5, tickMs: 0 },
};
export const P = { id: "p", kind: "person" as const };
/** A stream of a run (`x/1` is x's), or without a slash the main one's. */
export const stream = (id: string): Stream => ({
  id,
  kind: "chat",
  members: [P, { id: "a", kind: "agent" }],
  bindings: [],
});
export const runOf = (st: Stream) =>
  st.id.includes("/") ? (st.id.split("/")[0] as string) : null;
export const say = (
  inbox: Inbox,
  id: string,
  text: string,
  attachments?: Attachment[],
) =>
  inbox.append(
    id,
    { author: "p", body: { text, ...(attachments ? { attachments } : {}) } },
    { basis: null },
  );
export const texts = async (inbox: Inbox, id: string) =>
  (await inbox.history(id, { limit: 50 })).map((e) => e.text);

export async function world(
  options: Partial<AgentOptions> & {
    spec?: (run: string) => RunSpec | null | Promise<RunSpec | null>;
    streams?: string[];
    idleMs?: number;
    max?: number;
  } = {},
) {
  const { spec, streams, idleMs, max, ...rest } = options;
  const inbox = rest.inbox ?? createInbox({ store: createMemoryStore() });
  for (const id of streams ?? ["main", "x/1", "y/1"])
    if (!(await inbox.stream(id))) await inbox.saveStream(stream(id));
  const runtime = (rest.runtime as ScriptedAdapter) ?? scriptedAdapter();
  // As a process has it: it holds what it opened, and resumes what another did.
  const told = runtime.onAttach;
  runtime.onAttach = (c, x) => {
    x.host.holds = (s) =>
      [...x.host.opens, ...x.host.resumes].some((o) => o.session === s);
    told?.(c, x);
  };
  const agent = await createAgent({
    id: "a",
    inbox,
    runtime,
    ...fast,
    runs: {
      of: runOf,
      spec: spec ?? (() => ({ plugins: [] })),
      ...(idleMs === undefined ? {} : { idleMs }),
      ...(max === undefined ? {} : { max }),
    },
    ...rest,
  });
  const events: AgentEvent[] = [];
  agent.on((e) => events.push(e));
  /** What was told of runs as such: `x:open`. */
  const life = () =>
    events.flatMap((e) =>
      e.kind === "run" &&
      ["opening", "open", "closing", "closed", "waiting", "failed"].includes(
        e.event.kind,
      )
        ? [`${e.run}:${(e.event as RunLife).kind}`]
        : [],
    );
  const at = (run: string | null) => {
    const c = runtime.conversations.get(
      run === null ? "agent:a" : `agent:a/run/${run}`,
    );
    if (!c) throw new Error(`no conversation of ${run}`);
    return c;
  };
  const running = (run: string | null) =>
    agent
      .runs()
      .find((r) => r.id === run)
      ?.run.current()?.state === "active";
  const end = async (run: string | null) => {
    const turn = () =>
      agent
        .runs()
        .find((r) => r.id === run)
        ?.run.activity().turn?.id;
    const was = turn();
    at(run).driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => turn() !== was, `the end of ${run}'s turn`);
  };
  return { inbox, runtime, agent, events, life, at, running, end };
}
