import { describe, expect, test } from "bun:test";
import { scriptedRuntime } from "@botiverse/oar/testing";
import {
  createInbox,
  createMemoryStore,
  type Inbox,
  type Stream,
} from "@rien7/agent-inbox";
import { defineTool, ok, onlyEffects, s } from "@rien7/agent-tools";
import { type ApprovalRequest, createAgent, withPrefix } from "../src/index.ts";
import { oarAdapter } from "../src/oar.ts";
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
const CHAT: Stream = {
  id: "chat",
  kind: "chat",
  members: [
    { id: "p", kind: "person" },
    { id: "lead", kind: "agent" },
  ],
  bindings: [],
};
const web = defineTool({
  name: "web_search",
  description: "search the web",
  input: s.object({ q: s.string() }),
  effect: "read",
  run: () => ok({}, "results"),
});

async function rig(extra: Parameters<typeof crew>[0] = {}) {
  const inbox: Inbox = createInbox({ store: createMemoryStore() });
  await inbox.saveStream(CHAT);
  const main = scriptedAdapter();
  const other = scriptedAdapter();
  const team = crew({
    run: { wake: { quietMs: 5, maxWaitMs: 20 }, noticeMs: 5, tickMs: 0 },
    profiles: {
      quick: {
        description: "small, fast jobs",
        meta: { session: { model: "small" } },
      },
      research: {
        description: "reading and searching at length",
        runtime: other,
        meta: { session: { model: "big" } },
        // A tool given directly: no plugin needed.
        tools: [web],
      },
    },
    choose: () => "quick",
    ...extra,
  });
  const lead = await createAgent({
    id: "lead",
    inbox,
    runtime: main,
    chat: "chat",
    plugins: [team],
    ...fast,
  });
  await lead.start();
  await inbox.append(
    "chat",
    { author: "p", body: { text: "go" } },
    { basis: null },
  );
  await until(() => lead.run.current()?.state === "active", "lead turn");
  return { inbox, main, other, team, lead };
}

describe("crew profiles", () => {
  test("a profile's tool policies bind its workers only", async () => {
    const save = defineTool({
      name: "save",
      description: "save a file",
      input: s.object({}),
      effect: "write",
      run: () => ok({}, "saved"),
    });
    const r = await rig({
      profiles: {
        reader: {
          description: "reads only",
          plugins: [
            {
              name: "files",
              setup: () => ({
                tools: [{ tools: [web, save], scope: () => ({}) }],
              }),
            },
          ],
          toolPolicies: [
            onlyEffects({
              effects: ["read"],
              reason: "this worker reads only",
            }),
          ],
        },
      },
      choose: () => "reader",
    });
    const a = await r.lead.call("task_start", { title: "r", brief: "look" });
    const t = (a.result as { value: { id: string } }).value;
    await until(() => r.main.conversations.has(`task:${t.id}`), "worker");
    const w = r.main.conversations.get(`task:${t.id}`);
    await until(() => (w?.sent().length ?? 0) === 1, "worker turn");
    expect((await w?.call("web_search", { q: "x" }))?.text).toBe("results");
    expect((await w?.call("save", {}))?.result).toMatchObject({
      ok: false,
      error: { code: "denied", message: "this worker reads only" },
    });
    // The lead is not bound by it.
    expect((await r.lead.call("task_list", {})).result.ok).toBe(true);
    await r.lead.close();
  });

  test("the lead picks a profile: its runtime, meta and plugins; else choose decides", async () => {
    const r = await rig();
    const start = r.lead.tools().find((t) => t.tool.name === "task_start");
    expect(start?.tool.description).toContain(
      "research (reading and searching at length)",
    );
    const a = await r.lead.call("task_start", {
      title: "r",
      brief: "read up",
      profile: "research",
    });
    const ta = (a.result as { value: { id: string; profile?: string } }).value;
    expect(ta.profile).toBe("research");
    await until(
      () => r.other.conversations.has(`task:${ta.id}`),
      "on the other runtime",
    );
    const wa = r.other.conversations.get(`task:${ta.id}`);
    expect(r.main.conversations.has(`task:${ta.id}`)).toBe(false);
    expect(wa?.meta).toMatchObject({
      session: { model: "big" },
      profile: "research",
      task: { id: ta.id, title: "r" },
    });
    // Capabilities given directly come before the plugins'.
    expect(wa?.tools.map((t) => t.tool.name)).toEqual([
      "web_search",
      "task_report",
    ]);

    const b = await r.lead.call("task_start", {
      title: "q",
      brief: "quick one",
    });
    const tb = (b.result as { value: { id: string; profile?: string } }).value;
    expect(tb.profile).toBe("quick");
    await until(
      () => r.main.conversations.has(`task:${tb.id}`),
      "on the main runtime",
    );
    expect(r.main.conversations.get(`task:${tb.id}`)?.meta).toMatchObject({
      session: { model: "small" },
    });
    // The profile is in the record: a restart keeps it.
    expect((await r.team.crew().get(ta.id))?.profile).toBe("research");

    const bad = await r.lead.call("task_start", {
      title: "x",
      brief: "x",
      profile: "nope",
    });
    expect(bad.result).toMatchObject({
      ok: false,
      error: { code: "invalid_input" },
    });
    r.main.conversations
      .get("agent:lead")
      ?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await r.lead.close();
  });

  test("prefix, texts and wakeOn; the report reminder stays first among policies", async () => {
    const seen: string[] = [];
    const r = await rig({
      prefix: "crew_",
      wakeOn: ["done"],
      text: { reminder: (n) => `report with ${n.report}, please` },
      run: {
        wake: { quietMs: 5, maxWaitMs: 20 },
        noticeMs: 5,
        tickMs: 0,
        policies: [
          (end) => {
            seen.push(end.turn.reason);
            return null;
          },
        ],
      },
    });
    expect(r.lead.tools().map((t) => t.tool.name)).toEqual(
      expect.arrayContaining([
        "crew_task_start",
        "crew_task_send",
        "crew_task_list",
      ]),
    );
    const a = await r.lead.call("crew_task_start", {
      title: "t",
      brief: "do t",
    });
    const t = (a.result as { value: { id: string } }).value;
    await r.inbox.done("lead", "chat");
    r.main.conversations
      .get("agent:lead")
      ?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => r.lead.run.current() === null, "lead idle");
    const w = r.main.conversations.get(`task:${t.id}`);
    await until(() => (w?.sent().length ?? 0) === 1, "worker turn");
    expect(w?.tools.map((x) => x.tool.name)).toEqual(["crew_task_report"]);
    // No report: the crew's reminder still comes, with the replaced text.
    w?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => (w?.sent().length ?? 0) === 2, "reminder");
    expect(w?.sent()[1]).toContain("report with crew_task_report, please");
    // A question does not wake the lead (wakeOn: done only); done does.
    const report = w?.tools[0];
    await report?.call({ status: "question", text: "?" });
    await new Promise((res) => setTimeout(res, 40));
    const lc = r.main.conversations.get("agent:lead");
    expect(lc?.sent()).toHaveLength(1);
    await report?.call({ status: "done", text: "ok" });
    w?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => (lc?.sent().length ?? 0) === 2, "lead woken by done");
    expect(seen).toContain("follow_up");
    lc?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await r.lead.close();
  });

  test("oar: a profile's meta.session is laid over the session options", async () => {
    const options: Record<string, unknown>[] = [];
    const runtime = scriptedRuntime({
      turn: async (t) => {
        options.push(t.options as unknown as Record<string, unknown>);
        t.say("ok");
      },
    });
    const adapter = oarAdapter({
      runtime,
      installation: (await runtime.installation?.()) as never,
      declaration: { refusedSessionOptions: {} },
      sessionOptions: (_c, meta) => ({
        cwd: process.cwd(),
        env: {
          BASE: "1",
          TASK: String((meta?.task as { id?: string })?.id ?? ""),
        },
      }),
    });
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(CHAT);
    const lead = await createAgent({
      id: "lead",
      inbox,
      runtime: adapter,
      chat: "chat",
      ...fast,
    });
    const { assemble } = await import("../src/agent.ts");
    const w = await assemble(
      { inbox, runtime: adapter },
      {
        agent: "w",
        conversation: "task:x",
        turn: () => null,
        meta: { session: { env: { OVER: "2" } }, task: { id: "x" } },
        inboxTools: false,
        recall: false,
      },
    );
    await w.engine.send("task:x", { id: "m1", text: "hi" });
    await until(() => options.length === 1, "turn");
    expect(options[0]?.env).toEqual({ OVER: "2" });
    await w.close();
    await lead.close();
  });
});

describe("workers are agents", () => {
  test("a worker gets what an agent gets: approve, observers, background work, the kit's kv", async () => {
    const inbox: Inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(CHAT);
    const runtime = scriptedAdapter();
    const asked: ApprovalRequest[] = [];
    const runSeen: string[] = [];
    const spaces: string[] = [];
    let ranIn = "";
    const team = crew({
      run: { wake: { quietMs: 5, maxWaitMs: 20 }, noticeMs: 5, tickMs: 0 },
      worker: {
        plugins: [
          {
            name: "probe",
            setup: (ctx) => {
              ctx.kv();
              ctx.background("warm", async () => {
                ranIn = ctx.agent;
              });
              return { observe: { run: (e) => runSeen.push(e.kind) } };
            },
          },
        ],
      },
    });
    const lead = await createAgent({
      id: "lead",
      inbox,
      runtime,
      chat: "chat",
      plugins: [team],
      kv: (ns) => {
        spaces.push(ns);
        const m = new Map<string, unknown>();
        return {
          get: async (k) => m.get(k),
          put: async (k, v) => void m.set(k, v),
        };
      },
      approve: async (r) => {
        asked.push(r);
        return "deny";
      },
      ...fast,
    });
    await lead.start();
    await inbox.append(
      "chat",
      { author: "p", body: { text: "go" } },
      { basis: null },
    );
    await until(() => lead.run.current()?.state === "active", "lead turn");
    const a = await lead.call("task_start", { title: "t", brief: "do it" });
    const t = (a.result as { value: { id: string; worker: string } }).value;
    await until(() => runtime.conversations.has(`task:${t.id}`), "worker");
    const w = runtime.conversations.get(`task:${t.id}`);
    await until(() => (w?.sent().length ?? 0) === 1, "worker turn");
    expect(runSeen).toContain("turn_started");
    expect(spaces).toContain(`${t.worker}/probe`);
    w?.driver.emit({ kind: "approval", requestId: "r9", type: "permission" });
    await until(
      () => (w?.answers.length ?? 0) === 1,
      "worker approval answered",
    );
    expect(asked[0]).toMatchObject({
      kind: "runtime",
      agent: t.worker,
      requestId: "r9",
    });
    expect(w?.answers[0]).toEqual({ requestId: "r9", decision: "deny" });
    w?.driver.emit({ kind: "approval_answered", requestId: "r9" });
    await w?.call("task_report", { status: "progress", text: "half" });
    w?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    // Idle now: its background work runs in its own run.
    await until(() => ranIn === t.worker, "worker background");
    await lead.close();
  });

  test("workers do not start workers: crew among worker or profile plugins fails", async () => {
    const inbox: Inbox = createInbox({ store: createMemoryStore() });
    await expect(
      createAgent({
        id: "lead",
        inbox,
        runtime: scriptedAdapter(),
        plugins: [crew({ worker: { plugins: [crew()] } })],
      }),
    ).rejects.toThrow(
      "workers do not start workers: the worker plugins include crew",
    );
    await expect(
      createAgent({
        id: "lead",
        inbox,
        runtime: scriptedAdapter(),
        plugins: [
          crew({
            profiles: {
              deep: { description: "d", plugins: [withPrefix(crew(), "x_")] },
            },
          }),
        ],
      }),
    ).rejects.toThrow("the profile deep plugins include crew");
  });
});
