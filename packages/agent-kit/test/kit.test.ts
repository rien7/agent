import { describe, expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore,
  type Inbox,
  type Stream,
} from "@rien7/agent-inbox";
import { defineTool, ok, s } from "@rien7/agent-tools";
import {
  type AgentEvent,
  type AgentOptions,
  type AgentPlugin,
  createAgent,
  memoryKv,
} from "../src/index.ts";
import { crew } from "../src/plugins/crew.ts";
import { memory } from "../src/plugins/memory.ts";
import { kvReminderStore, reminders } from "../src/plugins/reminders.ts";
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
const P = { id: "p", kind: "person" as const, name: "P" };
const chat = (agent = "a"): Stream => ({
  id: "chat",
  kind: "chat",
  members: [P, { id: agent, kind: "agent" }],
  bindings: [],
});
const say = (inbox: Inbox, stream: string, text: string, author = "p") =>
  inbox.append(stream, { author, body: { text } }, { basis: null });
const texts = async (inbox: Inbox, stream: string) =>
  (await inbox.history(stream, { limit: 50 })).map((e) => e.text);

describe("kit", () => {
  test("chat form: texted, it sends two messages", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(chat());
    const runtime = scriptedAdapter();
    const agent = await createAgent({
      id: "a",
      inbox,
      runtime,
      chat: "chat",
      ...fast,
    });
    await agent.start();
    await say(inbox, "chat", "在吗");
    await until(() => agent.run.current()?.state === "active", "turn");
    const c = runtime.conversations.get("agent:a");
    expect(c?.sent()[0]).toMatch(/\] 在吗\n/);
    await agent.call("message_post", { text: "在" });
    await agent.call("message_post", { text: "什么事？" });
    c?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => agent.run.current() === null, "idle");
    expect(await texts(inbox, "chat")).toEqual(["在吗", "在", "什么事？"]);
    expect(c?.tools.map((t) => t.tool.name)).toEqual(
      expect.arrayContaining(["message_post", "context_search"]),
    );
    await agent.close();
    expect(c?.closed).toBe(true);
  });

  test("a host's own limits and framing for the context; a source it needs", async () => {
    const page = Array.from({ length: 1_200 }, (_, i) => `第${i}行`).join("\n");
    const open = async (options: Partial<AgentOptions>) => {
      const inbox = createInbox({ store: createMemoryStore() });
      await inbox.saveStream(chat());
      const runtime = scriptedAdapter();
      const agent = await createAgent({
        id: "a",
        inbox,
        runtime,
        chat: "chat",
        sources: [
          {
            id: "page",
            blocks: async () => [
              { id: "page.all", source: "page", delivery: "turn", text: page },
            ],
          },
        ],
        ...fast,
        ...options,
      });
      const events: AgentEvent[] = [];
      agent.on((e) => events.push(e));
      await agent.start();
      await say(inbox, "chat", "在吗");
      return { agent, runtime, events };
    };
    const sent = async (options: Partial<AgentOptions>) => {
      const { agent, runtime } = await open(options);
      await until(() => agent.run.current()?.state === "active", "turn");
      const text = runtime.conversations.get("agent:a")?.sent()[0] ?? "";
      await agent.close();
      return text;
    };
    // More than a turn's share: only counted, unless the host lifts the limit.
    expect(await sent({})).not.toContain("第1199行");
    const plain = await sent({
      context: {
        limits: { stable: Infinity, turnCap: Infinity, turnTotal: Infinity },
        renderer: {
          full: (b) => `[${b.id}] ${b.text}`,
          summary: (b) => b.id,
          group: () => "",
          separator: "\n",
        },
      },
    });
    expect(plain).toContain("[page.all] 第0行");
    expect(plain).toContain("第1199行");

    // Without a source it needs, no session is opened.
    const { agent, runtime, events } = await open({
      context: { required: ["rules"] },
      sources: [
        { id: "rules", blocks: () => Promise.reject(new Error("not here")) },
      ],
    });
    await until(
      () => events.some((e) => JSON.stringify(e).includes("not here")),
      "refused",
    );
    expect(runtime.conversations.get("agent:a")?.sent()).toEqual([]);
    await agent.close();
  });

  test("team form: no chat; a mention in a group wakes it, it answers there", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream({
      id: "g",
      kind: "group",
      title: "team",
      members: [P, { id: "q", kind: "person" }, { id: "a", kind: "agent" }],
      bindings: [],
    });
    const runtime = scriptedAdapter();
    const agent = await createAgent({ id: "a", inbox, runtime, ...fast });
    await agent.start();
    await say(inbox, "g", "随便聊聊", "q");
    await new Promise((r) => setTimeout(r, 40));
    expect(agent.run.current()).toBeNull();
    await inbox.append(
      "g",
      { author: "p", body: { text: "@a 帮忙看下" }, mentions: ["a"] },
      { basis: null },
    );
    await until(() => agent.run.current()?.state === "active", "turn");
    const c = runtime.conversations.get("agent:a");
    expect(c?.sent()[0]).toContain("inbox:stream/g");
    expect(c?.sent()[0]).toContain("帮忙看下");
    await agent.call("message_post", { text: "好的" });
    c?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => agent.run.current() === null, "idle");
    expect((await texts(inbox, "g")).at(-1)).toBe("好的");
    await agent.close();
  });

  test("an answer in another stream answers: no reminder, nothing waits; unless the host says otherwise", async () => {
    const run = async (answered?: () => void) => {
      const inbox = createInbox({ store: createMemoryStore() });
      await inbox.saveStream(chat());
      await inbox.saveStream({ ...chat(), id: "other" });
      const runtime = scriptedAdapter();
      const agent = await createAgent({
        id: "a",
        inbox,
        runtime,
        ...(answered ? { answered } : {}),
        ...fast,
      });
      await agent.start();
      await say(inbox, "chat", "any news?");
      await until(() => agent.run.current()?.state === "active", "turn");
      const [asked] = await inbox.history("chat", { limit: 1 });
      const out = await agent.call("message_post", {
        target: "inbox:stream/other",
        text: "here is the news",
        answers: [asked?.ref],
      });
      expect(out.result.ok).toBe(true);
      const c = runtime.conversations.get("agent:a");
      c?.driver.emit({ kind: "turn_ended", outcome: "completed" });
      await new Promise((r) => setTimeout(r, 40));
      const waiting = (await inbox.list("a")).map((i) => i.stream);
      const sent = c?.sent().length;
      await agent.close();
      return { waiting, sent, cursor: await inbox.cursor("a", "chat") };
    };
    const kept = await run();
    expect([kept.waiting, kept.sent]).toEqual([[], 1]);
    expect(kept.cursor).toMatchObject({ done: 1, doneReason: "answered" });
    // The host's own policy: nothing follows, so it is reminded.
    const own = await run(() => undefined);
    expect([own.waiting, own.sent]).toEqual([["chat"], 2]);
  });

  test("a plugin adds context, tools with its own scope, wake rules and ownership", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(chat());
    await inbox.saveStream({
      id: "alerts",
      kind: "alerts",
      members: [
        { id: "a", kind: "agent" },
        { id: "mon", kind: "system" },
      ],
      bindings: [],
    });
    const seen: unknown[] = [];
    const plugin: AgentPlugin = {
      name: "ops",
      setup: (ctx) => ({
        sources: [
          {
            id: "ops",
            blocks: async () => [
              {
                id: "ops.status",
                source: "ops",
                delivery: "turn",
                text: "all green",
              },
            ],
          },
        ],
        tools: [
          {
            tools: [
              defineTool({
                name: "ops_ping",
                description: "ping",
                input: s.object({}),
                effect: "read",
                run: (_i, c: { scope: { who: string } }) => {
                  seen.push(c.scope);
                  return ok({}, "pong");
                },
              }),
            ],
            scope: (t) => ({ who: `${t.agent}@${t.turn}` }),
          },
        ],
        classify: (item) => (item.kind === "alerts" ? "auto" : undefined),
        owns: { schedule: true },
        start: async () => void seen.push(`start ${ctx.agent}`),
      }),
    };
    const runtime = scriptedAdapter();
    const agent = await createAgent({
      id: "a",
      inbox,
      runtime,
      chat: "chat",
      plugins: [plugin],
      ...fast,
    });
    await agent.start();
    await inbox.append(
      "alerts",
      { author: "mon", kind: "event", body: { text: "disk 91%" } },
      { basis: null },
    );
    await until(() => agent.run.current()?.state === "active", "auto wake");
    const c = runtime.conversations.get("agent:a");
    expect(c?.host.opens[0]?.owns).toEqual({ schedule: true });
    expect(c?.sent()[0]).toContain("all green");
    expect(c?.sent()[0]).toContain("disk 91%");
    await agent.call("ops_ping", {});
    expect(seen).toEqual(["start a", { who: `a@${agent.run.current()?.id}` }]);
    c?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await agent.close();

    await expect(
      createAgent({
        id: "b",
        inbox,
        runtime,
        plugins: [
          {
            name: "dup",
            setup: () => ({
              tools: [
                {
                  tools: [
                    defineTool({
                      name: "message_post",
                      description: "x",
                      input: s.object({}),
                      effect: "read",
                      run: () => ok({}),
                    }),
                  ],
                  scope: () => ({}),
                },
              ],
            }),
          },
        ],
      }),
    ).rejects.toThrow("two tools are named message_post");
  });

  test("memory: notes are context, writes carry the turn, notes are readable by ref", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(chat());
    const runtime = scriptedAdapter();
    const mem = memory();
    const agent = await createAgent({
      id: "a",
      inbox,
      runtime,
      chat: "chat",
      plugins: [mem],
      ...fast,
    });
    await agent.start();
    await say(inbox, "chat", "记一下：我喜欢茶");
    await until(() => agent.run.current()?.state === "active", "turn");
    const w = await agent.call("memory_write", {
      key: "MEMORY.md",
      content: "- 喜欢茶",
    });
    expect(w.result).toMatchObject({ ok: true });
    const blame = await mem.space().blame("MEMORY.md");
    expect(JSON.stringify(blame)).toContain(agent.run.current()?.id ?? "?");
    const c = runtime.conversations.get("agent:a");
    c?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => agent.run.current() === null, "idle");
    await say(inbox, "chat", "我喜欢什么？");
    await until(() => (c?.sent().length ?? 0) >= 2, "turn 2");
    expect(c?.sent().at(-1)).toContain("喜欢茶");
    expect(c?.host.opens[0]?.owns).toEqual({ memory: true });
    await agent.close();
  });

  test("crew: a worker is assembled on the same runtime, reports, and the lead is woken", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(chat("lead"));
    const runtime = scriptedAdapter();
    const team = crew({
      run: { wake: { quietMs: 5, maxWaitMs: 20 }, noticeMs: 5, tickMs: 0 },
    });
    const lead = await createAgent({
      id: "lead",
      inbox,
      runtime,
      chat: "chat",
      plugins: [team],
      ...fast,
    });
    await lead.start();
    await say(inbox, "chat", "查一下天气");
    await until(() => lead.run.current()?.state === "active", "lead turn");
    const started = await lead.call("task_start", {
      title: "天气",
      brief: "查青岛明天的天气",
    });
    const task = (started.result as { value: { id: string } }).value;
    await lead.call("message_post", { text: "我去查" });
    const lc = runtime.conversations.get("agent:lead");
    lc?.driver.emit({ kind: "turn_ended", outcome: "completed" });

    await until(
      () => runtime.conversations.has(`task:${task.id}`),
      "worker attached",
    );
    const wc = runtime.conversations.get(`task:${task.id}`);
    await until(() => (wc?.sent().length ?? 0) === 1, "worker turn");
    expect(wc?.sent()[0]).toContain("查青岛明天的天气");
    // What the person said in the lead's turn goes with the brief as written.
    expect(wc?.sent()[0]).toContain(": 查一下天气");
    expect((started.result as { text: string }).text).toContain(
      "1 entry of inbox:stream/chat went with it as written",
    );
    expect(JSON.stringify(wc?.host.opens[0]?.opening)).toContain("task_report");
    // A worker answers with its report: it is not told how a chat is answered.
    expect(JSON.stringify(wc?.host.opens[0]?.opening)).not.toContain(
      "reaches nobody",
    );
    expect(wc?.sent()[0]).not.toContain("reaches nobody");
    expect(wc?.tools.map((t) => t.tool.name)).toEqual(["task_report"]);
    const report = wc?.tools[0];
    let out:
      | Awaited<ReturnType<NonNullable<typeof report>["call"]>>
      | undefined;
    await until(async () => {
      out = await report?.call({ status: "done", text: "晴，18 度" });
      return out?.result.ok === true;
    }, "worker turn running");
    expect(out?.result).toMatchObject({ ok: true });
    wc?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => wc?.closed === true, "worker released");
    await until(() => (lc?.sent().length ?? 0) === 2, "lead woken");
    expect(lc?.sent()[1]).toContain(`inbox:stream/${task.id}`);
    expect(lc?.sent()[1]).toContain("晴，18 度");
    expect(await team.crew().list()).toEqual([]);
    lc?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await lead.close();
  });

  test("reminders survive a restart and arrive as the clock", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(chat());
    const kv = memoryKv();
    const store = kvReminderStore(kv, "reminders");
    const make = async () => {
      const runtime = scriptedAdapter();
      const agent = await createAgent({
        id: "a",
        inbox,
        runtime,
        chat: "chat",
        plugins: [reminders({ store })],
        ...fast,
      });
      return { agent, runtime };
    };
    const first = await make();
    await first.agent.start();
    await say(inbox, "chat", "一会儿提醒我出门");
    await until(() => first.agent.run.current()?.state === "active", "turn");
    const set = await first.agent.call("remind", {
      at: new Date(Date.now() + 120).toISOString(),
      text: "该出门了",
    });
    expect(set.result).toMatchObject({ ok: true });
    await first.agent.call("message_post", { text: "好" });
    first.runtime.conversations
      .get("agent:a")
      ?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await first.agent.close();
    expect(await store.all()).toHaveLength(1);

    const second = await make();
    await second.agent.start();
    const c = second.runtime.conversations.get("agent:a");
    await until(() => (c?.sent().length ?? 0) === 1, "reminder wakes", 3_000);
    expect(c?.sent()[0]).toMatch(/\] \(reminder\) 该出门了\n/);
    expect(await store.all()).toEqual([]);
    c?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await second.agent.close();
  });
});
