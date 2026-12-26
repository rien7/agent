import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scriptedRuntime } from "@botiverse/oar/testing";
import type { InboxTool } from "@rien7/agent-inbox";
import { p, scriptedJudge } from "@rien7/agent-judge/testing";
import { answerAsk, asksIn } from "@rien7/agent-kit";
import { invoke } from "@rien7/agent-tools";
import { createPersonalAgent, type PersonalAgent } from "../src/agent.ts";

const until = async (
  cond: () => boolean | Promise<boolean>,
  what: string,
  ms = 5_000,
) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe("personal agent over a scripted runtime", () => {
  test("texted, it answers twice, hands work off, and texts the result", async () => {
    let agent: PersonalAgent | null = null;
    const inputs: { conversation: string; input: string }[] = [];
    const runtime = scriptedRuntime({
      turn: async (t) => {
        const conversation = t.options.env?.CONVERSATION ?? "";
        inputs.push({ conversation, input: t.input });
        const a = agent as PersonalAgent;
        if (conversation === "lead") {
          if (t.input.includes("inbox:stream/task-")) {
            const [task] = await a.crew.list({ all: true });
            await a.call("message_post", {
              text: `行程好了：${task?.last ?? ""}`,
            });
          } else if (t.input.includes("青岛")) {
            await a.call("message_post", { text: "好，我安排一下" });
            await a.call("task_start", {
              title: "青岛行程",
              brief: "整理下周去青岛三天的行程",
            });
            await a.call("memory_write", {
              key: "MEMORY.md",
              content: "- 下周去青岛",
            });
          }
        } else if (conversation.startsWith("task:")) {
          const id = conversation.slice("task:".length);
          const task = await a.crew.get(id);
          await invoke(
            a.crew.workerTools()[0] as InboxTool,
            { status: "done", text: "栈桥、崂山、八大关" },
            { scope: { reader: task?.worker ?? "", stream: id } },
          );
        }
        t.say("ok");
      },
    });
    agent = await createPersonalAgent({
      runtime,
      installation: (await runtime.installation?.()) as never,
      declaration: { refusedSessionOptions: {} },
      sessionOptions: (conversation) => ({
        cwd: process.cwd(),
        env: { CONVERSATION: conversation },
      }),
      owner: { id: "owner", name: "Owner" },
    });
    try {
      await agent.start();
      await agent.text("帮我整理下周去青岛的行程");
      await until(
        async () =>
          (await agent?.inbox.history("chat", { limit: 10 }))?.length === 3,
        "three messages in the chat",
      );
      const chat = await agent.inbox.history("chat", { limit: 10 });
      expect(chat.map((e) => [e.author.id, e.text])).toEqual([
        ["owner", "帮我整理下周去青岛的行程"],
        ["agent", "好，我安排一下"],
        ["agent", "行程好了：栈桥、崂山、八大关"],
      ]);
      // The owner's text was the lead's turn, as written.
      expect(inputs[0]?.conversation).toBe("lead");
      expect(inputs[0]?.input).toMatch(/\] 帮我整理下周去青岛的行程/);
      // The worker got the brief, and knew its task.
      const worker = inputs.find((i) => i.conversation.startsWith("task:"));
      expect(worker?.input).toContain("整理下周去青岛三天的行程");
      expect((await agent.crew.list({ all: true }))[0]?.status).toBe("done");
      // The memory write went through with the turn's attribution.
      const ctx = await agent.engine.ledger("lead");
      expect(ctx?.turns).toBe(2);
      expect(
        inputs.filter((i) => i.conversation === "lead").at(-1)?.input,
      ).toContain("下周去青岛");
      expect(agent.toolNames).toEqual(
        expect.arrayContaining([
          "message_post",
          "task_start",
          "memory_write",
          "context_search",
          "remind",
        ]),
      );
    } finally {
      await agent.close();
    }
  });

  test("a reminder arrives in the chat as the clock and wakes the agent", async () => {
    let agent: PersonalAgent | null = null;
    const inputs: string[] = [];
    const runtime = scriptedRuntime({
      turn: async (t) => {
        inputs.push(t.input);
        if (t.input.includes("提醒我"))
          await (agent as PersonalAgent).call("remind", {
            at: new Date(Date.now() + 50).toISOString(),
            text: "该出门了",
          });
        if (t.input.includes("该出门了"))
          await (agent as PersonalAgent).call("message_post", {
            text: "该出门了！",
          });
        if (t.input.includes("提醒我"))
          await (agent as PersonalAgent).call("message_post", { text: "好" });
        t.say("ok");
      },
    });
    agent = await createPersonalAgent({
      runtime,
      installation: (await runtime.installation?.()) as never,
      declaration: { refusedSessionOptions: {} },
      sessionOptions: () => ({ cwd: process.cwd() }),
      owner: { id: "owner" },
    });
    try {
      await agent.start();
      await agent.text("一会儿提醒我出门");
      await until(
        () => inputs.some((i) => i.includes("(reminder)")),
        "reminder turn",
      );
      expect(inputs.find((i) => i.includes("该出门了"))).toMatch(
        /\] \(reminder\) 该出门了/,
      );
      await until(
        async () =>
          (await agent?.inbox.history("chat", { limit: 10 }))?.some(
            (e) => e.text === "该出门了！",
          ) ?? false,
        "reminder answered",
      );
    } finally {
      await agent.close();
    }
  });

  test("over one database, a restart keeps the journal, and an answer given while it was down is taken", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "pa-")), "agent.db");
    const inputs: string[] = [];
    const boot = async () => {
      let agent: PersonalAgent | null = null;
      const runtime = scriptedRuntime({
        turn: async (t) => {
          inputs.push(t.input);
          if (t.input.includes("哪家"))
            await (agent as PersonalAgent).call("ask_person", {
              question: "订哪家？",
              options: ["海边那家", "市区那家"],
            });
          t.say("ok");
        },
      });
      agent = await createPersonalAgent({
        runtime,
        installation: (await runtime.installation?.()) as never,
        declaration: { refusedSessionOptions: {} },
        sessionOptions: () => ({ cwd: process.cwd() }),
        owner: { id: "owner" },
        db: new Database(file),
      });
      return agent;
    };

    const first = await boot();
    await first.start();
    await first.text("酒店订哪家好");
    await until(
      async () => (await asksIn(first.inbox, "chat")).length === 1,
      "asked",
    );
    await until(
      async () => ((await first.journal?.list()) ?? []).some((j) => j.endedAt),
      "turn journaled",
    );
    await first.close();

    const [ask] = await asksIn(first.inbox, "chat");
    await answerAsk(first.inbox, "chat", {
      ask: ask?.ask as never,
      seq: ask?.seq as number,
      by: "owner",
      choice: "2",
    });

    const second = await boot();
    try {
      await second.start();
      await until(
        async () =>
          (await asksIn(second.inbox, "chat"))[0]?.ask.done === "answered",
        "the ask shows the answer",
      );
      await until(() => inputs.some((i) => i.includes("市区那家")), "woken");
      const turns = (await second.journal?.list()) ?? [];
      expect(turns.length).toBeGreaterThanOrEqual(2);
    } finally {
      await second.close();
    }
  }, 20_000);

  test("a group where nothing waits on it goes to the judge first", async () => {
    let agent: PersonalAgent | null = null;
    const inputs: string[] = [];
    const runtime = scriptedRuntime({
      turn: async (t) => {
        inputs.push(t.input);
        t.say("ok");
      },
    });
    const asked: string[] = [];
    agent = await createPersonalAgent({
      runtime,
      installation: (await runtime.installation?.()) as never,
      declaration: { refusedSessionOptions: {} },
      sessionOptions: () => ({ cwd: process.cwd() }),
      owner: { id: "owner" },
      screen: {
        judge: scriptedJudge((input) => {
          const text = JSON.stringify(input.evidence);
          asked.push(text);
          return { wake: p(text.includes("急") ? 0.9 : 0.1) };
        }),
        instructions: "Wake for anything urgent.",
        windowMs: 20,
      },
    });
    try {
      await agent.inbox.saveStream({
        id: "g",
        kind: "group",
        members: [
          { id: "owner", kind: "person" },
          { id: "friend", kind: "person" },
          { id: "agent", kind: "agent" },
        ],
        bindings: [],
      });
      await agent.start();
      await agent.inbox.append(
        "g",
        { author: "friend", body: { text: "周末吃什么" } },
        { basis: null },
      );
      await until(() => asked.length === 1, "judged");
      await new Promise((r) => setTimeout(r, 100));
      expect(inputs).toEqual([]);
      await agent.inbox.append(
        "g",
        { author: "friend", body: { text: "急：明早的车票还没买" } },
        { basis: null },
      );
      await until(() => inputs.length === 1, "screened in");
      expect(inputs[0]).toContain("车票");
      const screens = (await agent.journal?.screens()) ?? [];
      expect(screens.length).toBeGreaterThanOrEqual(2);
    } finally {
      await agent.close();
    }
  });
});
