import { describe, expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore,
  type Stream,
} from "@rien7/agent-inbox";
import { JudgeError } from "@rien7/agent-judge";
import { p, scriptedJudge } from "@rien7/agent-judge/testing";
import { createAgent, memoryKv } from "../src/index.ts";
import { journal } from "../src/plugins/journal.ts";
import { judgeScreen, screen } from "../src/plugins/screen.ts";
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
const G: Stream = {
  id: "g",
  kind: "group",
  title: "ops",
  members: [
    { id: "p", kind: "person", name: "P" },
    { id: "q", kind: "person", name: "Q" },
    { id: "a", kind: "agent" },
  ],
  bindings: [],
};

describe("judgeScreen", () => {
  test("a judge decides which unaddressed group messages are worth a turn; the journal keeps the screenings", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(G);
    const judge = scriptedJudge((input) => {
      const ev = input.evidence as { entries: { text: string }[] };
      return {
        wake: p(ev.entries.some((e) => e.text.includes("deploy")) ? 0.9 : 0.1),
      };
    });
    const judged: string[] = [];
    const runtime = scriptedAdapter();
    const j = journal();
    const agent = await createAgent({
      id: "a",
      inbox,
      runtime,
      wake: { quietMs: 5, maxWaitMs: 20, screenWindowMs: 10 },
      run: { noticeMs: 5, tickMs: 0 },
      plugins: [
        screen({
          judge,
          instructions: "Production incidents matter.",
          onJudged: (_s, x) => judged.push(String(x.verdict)),
        }),
        j,
      ],
    });
    await agent.start();
    const turns = () =>
      runtime.conversations.get("agent:a")?.sent().length ?? 0;
    const say = (author: string, text: string) =>
      inbox.append("g", { author, body: { text } }, { basis: null });

    await say("p", "lunch?");
    await until(() => judged.length === 1, "judged");
    expect(judged).toEqual(["skip"]);
    expect(judge.calls[0]).toMatchObject({
      instructions: "Production incidents matter.",
      evidence: {
        stream: { kind: "group", title: "ops" },
        entries: [
          { seq: 1, author: "P", authorKind: "person", text: "lunch?" },
        ],
      },
      questions: [{ kind: "predicate", name: "wake" }],
    });
    expect(turns()).toBe(0);

    await say("q", "the deploy failed");
    await until(() => turns() === 1, "screened-in turn");
    expect(agent.run.current()?.reason).toBe("auto");
    expect(runtime.conversations.get("agent:a")?.sent()[0]).toContain(
      "1 entries up to #1",
    );
    const screens = await j.screens();
    expect(screens.map((s) => s.results[0]?.verdict)).toEqual(["wake", "skip"]);
    await agent.close();
  });

  test("what it asks by is read at each screening; the host asks more and decides itself, and the turn is told why", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(G);
    let instructions = "Nothing matters.";
    const judge = scriptedJudge((input) => {
      const ev = input.evidence as { said: string[] };
      const money = ev.said.some((t) => t.includes("bill"));
      return {
        wake: p(money ? 0.9 : 0.2),
        focus: {
          kind: "choice",
          value: money ? "money" : "none",
          probability: 0.9,
          confidence: null,
          distribution: [],
        },
      };
    });
    const runtime = scriptedAdapter();
    const agent = await createAgent({
      id: "a",
      inbox,
      runtime,
      wake: { quietMs: 5, maxWaitMs: 20, screenWindowMs: 10 },
      run: { noticeMs: 5, tickMs: 0 },
      plugins: [
        screen({
          judge,
          instructions: () => instructions,
          questions: async () => [
            {
              kind: "choice",
              name: "focus",
              instructions: "Which concern?",
              choices: [
                { value: "money", description: "bills" },
                { value: "none", description: "none" },
              ],
            },
          ],
          evidence: (item) => ({ said: item.entries.map((e) => e.text) }),
          verdict: (j) => {
            const w = j.answers.wake;
            const f = j.answers.focus;
            if (w?.kind !== "predicate" || w.probability < 0.5) return "skip";
            return {
              wake: true,
              why: `because of ${f?.kind === "choice" ? f.value : "?"}`,
            };
          },
        }),
      ],
    });
    await agent.start();
    const sent = () => runtime.conversations.get("agent:a")?.sent() ?? [];
    const say = (author: string, text: string) =>
      inbox.append("g", { author, body: { text } }, { basis: null });

    await say("p", "lunch?");
    await until(() => judge.calls.length === 1, "judged");
    expect(judge.calls[0]?.instructions).toBe("Nothing matters.");
    expect(judge.calls[0]?.questions.map((q) => q.name)).toEqual([
      "wake",
      "focus",
    ]);
    expect(judge.calls[0]?.evidence).toEqual({ said: ["lunch?"] });

    instructions = "Money matters.";
    await say("q", "the bill is due");
    await until(() => sent().length === 1, "woken");
    expect(judge.calls[1]?.instructions).toBe("Money matters.");
    expect(sent()[0]).toContain(
      "inbox:stream/g was put to a screen, which woke you for it: because of money",
    );
    await agent.close();
  });

  test("a host's question called wake, or instructions that cannot be read, hold the streams as a failure does", async () => {
    const item = {
      item: {
        stream: "g",
        ref: "inbox:stream/g",
        kind: "group",
        settle: "read" as const,
        unread: 1,
        untold: 1,
        waiting: 0,
        waitingBy: { person: 0, agent: 0, system: 0 },
        messagesBy: { person: 0, agent: 0, system: 0 },
        waitingUnread: 0,
        waitingUnreadBy: { person: 0, agent: 0, system: 0 },
        mentionsYou: false,
        newestAt: null,
        seq: 1,
        seen: 0,
      },
      entries: [],
    };
    const judge = scriptedJudge(() => ({ wake: p(0.9) }));
    const signal = new AbortController().signal;
    const clash = judgeScreen({
      judge,
      instructions: "",
      questions: [{ kind: "predicate", name: "wake", instructions: "?" }],
      retries: 1,
      retryMs: 5,
    });
    expect(await clash([item], signal)).toEqual([{ laterMs: 5 }]);
    expect(await clash([item], signal)).toEqual(["skip"]);
    const unread = judgeScreen({
      judge,
      instructions: () => {
        throw new Error("no store");
      },
      retryMs: 5,
    });
    expect(await unread([item], signal)).toEqual([{ laterMs: 5 }]);
    expect(judge.calls).toEqual([]);
  });

  test("over budget it skips without asking; a transient failure holds, then skips", async () => {
    const item = (seq: number) => ({
      item: {
        stream: "g",
        ref: "inbox:stream/g",
        kind: "group",
        settle: "read" as const,
        unread: 1,
        untold: 1,
        waiting: 0,
        waitingBy: { person: 0, agent: 0, system: 0 },
        messagesBy: { person: 0, agent: 0, system: 0 },
        waitingUnread: 0,
        waitingUnreadBy: { person: 0, agent: 0, system: 0 },
        mentionsYou: false,
        newestAt: null,
        seq,
        seen: 0,
      },
      entries: [],
    });
    const ok = judgeScreen({
      judge: scriptedJudge(() => ({ wake: p(0.9) })),
      instructions: "",
      perHour: 1,
    });
    const signal = new AbortController().signal;
    expect(await ok([item(1)], signal)).toEqual(["wake"]);
    expect(await ok([item(2)], signal)).toEqual(["skip"]);

    // With a store, the count outlives the screen (a restart).
    const store = memoryKv();
    const kept = () =>
      judgeScreen({
        judge: scriptedJudge(() => ({ wake: p(0.9) })),
        instructions: "",
        perHour: 1,
        store,
      });
    expect(await kept()([item(1)], signal)).toEqual(["wake"]);
    expect(await kept()([item(2)], signal)).toEqual(["skip"]);

    const down = judgeScreen({
      judge: scriptedJudge(() => {
        throw new JudgeError("server", 503);
      }),
      instructions: "",
      retries: 1,
      retryMs: 5,
    });
    expect(await down([item(1)], signal)).toEqual([{ laterMs: 5 }]);
    expect(await down([item(1)], signal)).toEqual(["skip"]);
  });
});
