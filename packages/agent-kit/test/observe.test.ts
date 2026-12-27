import { describe, expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore,
  type Stream,
} from "@rien7/agent-inbox";
import { defineTool, holdWhen, ok, s } from "@rien7/agent-tools";
import {
  type AgentPlugin,
  answerAsk,
  asksIn,
  createAgent,
  inboxApprove,
  memoryKv,
} from "../src/index.ts";
import { crew } from "../src/plugins/crew.ts";
import { scriptedAdapter } from "../src/testing.ts";

const until = async (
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
const fast = {
  wake: { quietMs: 5, maxWaitMs: 20 },
  run: { noticeMs: 5, tickMs: 0 },
};
const chat: Stream = {
  id: "chat",
  kind: "chat",
  members: [
    { id: "p", kind: "person" },
    { id: "lead", kind: "agent" },
  ],
  bindings: [],
};
const save = defineTool({
  name: "save",
  description: "Save a note.",
  input: s.object({ text: s.string() }),
  effect: "write",
  run: ({ text }) => ok({ text }, `saved ${text}`),
});
const files: AgentPlugin = {
  name: "files",
  setup: () => ({ tools: [{ tools: [save], scope: () => ({}) }] }),
};

async function rig() {
  const inbox = createInbox({ store: createMemoryStore() });
  await inbox.saveStream(chat);
  const store = memoryKv();
  const approvals = inboxApprove({ inbox });
  const runtime = scriptedAdapter();
  const team = crew({
    run: { wake: { quietMs: 5, maxWaitMs: 20 }, noticeMs: 5, tickMs: 0 },
    worker: {
      plugins: [files],
      toolPolicies: [
        holdWhen({ match: (t) => t.name === "save", reason: "confirm" }),
      ],
    },
  });
  const lead = await createAgent({
    id: "lead",
    inbox,
    runtime,
    chat: "chat",
    store,
    plugins: [team],
    approve: approvals.approve,
    ...fast,
  });
  await lead.start();
  await inbox.append(
    "chat",
    { author: "p", body: { text: "go" } },
    { basis: null },
  );
  await until(() => lead.run.current()?.state === "active", "lead turn");
  const started = await lead.call("task_start", { title: "t", brief: "do it" });
  const task = (started.result as { value: { id: string } }).value.id;
  await until(() => runtime.conversations.has(`task:${task}`), "worker");
  const w = runtime.conversations.get(`task:${task}`);
  await until(() => (w?.sent().length ?? 0) === 1, "worker turn");
  return { inbox, store, approvals, runtime, team, lead, task, w };
}

describe("watching a worker", () => {
  test("the timeline reads the task stream: brief, instruction, reports, waiting on a person, done", async () => {
    const r = await rig();
    await r.lead.call("task_send", { task: r.task, text: "also check X" });
    await r.w?.call("task_report", { status: "progress", text: "half way" });
    await r.w?.call("save", { text: "x" });
    const [a] = (await asksIn(r.inbox, "chat")).filter(
      (x) => x.decision.state === "open",
    );
    await answerAsk(r.inbox, "chat", {
      ask: a?.ask as never,
      seq: a?.seq as number,
      by: "p",
      choice: "allow",
    });
    await until(
      async () =>
        (await r.team.crew().timeline(r.task)).some(
          (i) => i.kind === "resumed",
        ),
      "resumed",
    );
    await r.w?.call("task_report", { status: "done", text: "all done" });
    const items = await r.team.crew().timeline(r.task);
    expect(items.map((i) => i.kind)).toEqual([
      "brief",
      "instruction",
      "progress",
      "waiting",
      "resumed",
      "done",
    ]);
    expect(items[0]).toMatchObject({
      by: "lead",
      quoted: { stream: "chat", seqs: [1] },
    });
    expect(items[0]?.text).toStartWith(
      "do it\n\nAs written in inbox:stream/chat:",
    );
    expect(items.at(-1)?.text).toBe("all done");
    await r.lead.close();
    r.approvals.close();
  });

  test("a person stops a task; the timeline says who", async () => {
    const r = await rig();
    await r.team.crew().stop(r.task, "not needed", { by: "p" });
    const last = (await r.team.crew().timeline(r.task)).at(-1);
    expect(last).toMatchObject({
      kind: "stopped",
      by: "p",
      text: "stopped by p: not needed",
    });
    expect((await r.team.crew().get(r.task))?.status).toBe("cancelled");
    await r.lead.close();
    r.approvals.close();
  });

  test("activity: what the worker did, live and once it is gone", async () => {
    const r = await rig();
    const host = r.w?.host;
    const session = host?.opens.at(-1)?.session as string;
    const sink = host?.sink(session);
    const at = new Date().toISOString();
    sink?.record({
      kind: "tool_started",
      at,
      callId: "c1",
      tool: "Bash",
      input: "ls",
    });
    sink?.record({ kind: "tool_ended", at, callId: "c1", failed: false });
    sink?.record({
      kind: "tool_started",
      at,
      callId: "c2",
      tool: "Read",
      input: "a.txt",
    });
    await until(
      async () => ((await r.team.activity(r.task))?.running.length ?? 0) === 1,
      "recorded",
    );
    const live = await r.team.activity(r.task);
    expect(live?.live).toBe(true);
    expect(live?.actions.map((x) => x.tool)).toContain("Bash");
    expect(live?.running.map((x) => x.tool)).toEqual(["Read"]);
    await r.w?.call("task_report", { status: "done", text: "ok" });
    r.w?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(
      async () => (await r.team.activity(r.task))?.live === false,
      "worker gone",
    );
    // Kept in the kit's store: still there once the worker is gone.
    expect(
      (await r.team.activity(r.task))?.actions.map((x) => x.tool),
    ).toContain("Bash");
    await r.lead.close();
    r.approvals.close();
  });
});
