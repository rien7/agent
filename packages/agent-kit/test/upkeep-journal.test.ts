import { describe, expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore as createInboxStore,
  type Stream,
} from "@rien7/agent-inbox";
import {
  createMemoryStore,
  narrowSpace,
  openMemory,
} from "@rien7/agent-memory";
import { defaultHealthPolicy } from "@rien7/agent-memory/core";
import { type AgentPlugin, createAgent } from "../src/index.ts";
import { journal } from "../src/plugins/journal.ts";
import { memory, memoryStreamOf } from "../src/plugins/memory.ts";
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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fast = {
  wake: { quietMs: 5, maxWaitMs: 20 },
  run: { noticeMs: 5, tickMs: 0 },
};
const CHAT: Stream = {
  id: "chat",
  kind: "chat",
  members: [
    { id: "p", kind: "person" },
    { id: "a", kind: "agent" },
  ],
  bindings: [],
};

async function rig(plugins: AgentPlugin[] = []) {
  const inbox = createInbox({ store: createInboxStore() });
  await inbox.saveStream(CHAT);
  const runtime = scriptedAdapter();
  const j = journal();
  const agent = await createAgent({
    id: "a",
    inbox,
    runtime,
    chat: "chat",
    plugins: [...plugins, j],
    ...fast,
  });
  await agent.start();
  const c = () => runtime.conversations.get("agent:a");
  const turns = () => c()?.sent().length ?? 0;
  const end = async () => {
    c()?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => agent.run.current() === null, "idle");
  };
  const say = (text: string) =>
    inbox.append("chat", { author: "p", body: { text } }, { basis: null });
  return { inbox, agent, c, turns, end, say, j };
}

describe("journal", () => {
  test("each turn: why it ran, its tool calls, how it ended, what it used", async () => {
    const r = await rig();
    await r.say("hi");
    await until(() => r.agent.run.current()?.state === "active", "turn");
    await r.agent.call("message_post", { text: "hello" });
    r.c()?.driver.emit({
      kind: "usage",
      tokens: { input: 120, output: 8 },
    });
    await r.end();
    await until(
      async () => (await r.j.list())[0]?.outcome !== undefined,
      "the turn's end in the journal",
    );
    const [j] = await r.j.list();
    expect(j).toMatchObject({
      reason: "person",
      focus: ["chat"],
      attempt: 1,
      outcome: "completed",
      next: "none",
      usage: { input: 120, output: 8 },
      steps: [{ kind: "tool", tool: "message_post", outcome: "ok" }],
    });
    expect(typeof j?.ms).toBe("number");
    expect(await r.j.get(j?.turn as string)).toEqual(j ?? null);
    await r.agent.close();
  });
});

describe("memory upkeep", () => {
  test("hints: findings at an idle point go to the agent's memory stream and wake it; not again while nothing changed", async () => {
    const space = openMemory({ store: createMemoryStore() });
    await space.write("scratch.md", "loose\n", {
      kind: "owner",
      id: "o1",
      author: "owner",
      at: new Date().toISOString(),
    });
    const r = await rig([memory({ space })]);
    await r.say("hi");
    await until(() => r.turns() === 1, "turn");
    await r.agent.call("message_post", { text: "hello" });
    await r.end();
    const stream = memoryStreamOf("a");
    await until(async () => (await r.inbox.stream(stream)) !== null, "hint");
    const [hint] = await r.inbox.history(stream, { after: 0, limit: 5 });
    expect(hint?.text).toContain("scratch.md");
    expect(hint?.mentions).toEqual(["a"]);
    await until(() => r.turns() === 2, "woken by the hint");
    await r.inbox.done("a", stream);
    await r.end();
    await sleep(40);
    expect(await r.inbox.history(stream, { after: 0, limit: 5 })).toHaveLength(
      1,
    );
    await r.agent.close();
  });

  test("a stale note is no hint by default: whether it still holds is for a person; a host may have it told", async () => {
    const stale = async (hintKinds?: ("stale" | "stray_file")[]) => {
      const space = openMemory({
        store: createMemoryStore(),
        policy: { health: { ...defaultHealthPolicy, staleDays: 0 } },
      });
      await space.write("notes/a.md", "- kept\n", {
        kind: "owner",
        id: "o1",
        author: "owner",
        at: new Date().toISOString(),
      });
      expect((await space.findings()).map((f) => f.kind)).toEqual(["stale"]);
      const r = await rig([
        memory({ space, ...(hintKinds ? { upkeep: { hintKinds } } : {}) }),
      ]);
      await r.say("hi");
      await until(() => r.turns() === 1, "turn");
      await r.agent.call("message_post", { text: "hello" });
      await r.end();
      const hinted = () =>
        r.inbox.stream(memoryStreamOf("a")).then((x) => x !== null);
      if (hintKinds?.includes("stale")) await until(hinted, "hint");
      else await sleep(100);
      const said = await hinted();
      await r.agent.close();
      return said;
    };
    expect(await stale()).toBe(false);
    expect(await stale(["stray_file"])).toBe(false);
    expect(await stale(["stale"])).toBe(true);
  });

  test("a part of a space has no upkeep: the agent starts, and asking for it is refused", async () => {
    const whole = openMemory({ store: createMemoryStore() });
    await whole.write("scratch.md", "loose\n", {
      kind: "turn",
      id: "t0",
      author: "agent",
      at: new Date().toISOString(),
    });
    const space = narrowSpace(whole, { read: () => true, write: () => true });
    const plugin = memory({ space });
    const r = await rig([plugin]);
    await r.say("hi");
    await until(() => r.turns() === 1, "turn");
    await r.end();
    await sleep(40);
    expect(await r.inbox.stream(memoryStreamOf("a"))).toBeNull();
    expect(await plugin.upkeep()).toBeNull();
    await r.agent.close();
    await expect(rig([memory({ space, upkeep: {} })])).rejects.toThrow(
      "upkeep is for the whole space",
    );
  });

  test("a job: the host's executor edits a staged copy; it commits, and the evidence is used up", async () => {
    const space = openMemory({ store: createMemoryStore() });
    const seen: number[] = [];
    const plugin = memory({
      space,
      upkeep: {
        hints: false,
        job: {
          execute: async (stage) => {
            seen.push(stage.job.evidence.length);
            stage.files.set("MEMORY.md", "- likes tea\n");
          },
        },
      },
    });
    const r = await rig([plugin]);
    await r.say("I like tea");
    await until(() => r.turns() === 1, "turn");
    await r.agent.call("message_post", { text: "noted" });
    await r.end();
    expect(await plugin.upkeep()).toEqual({ outcome: "applied" });
    expect(seen).toEqual([2]);
    expect((await space.blame("MEMORY.md"))[0]?.line.raw).toBe("- likes tea");
    // The evidence is used up: a later job (checking lines, say) gets none of it again.
    await plugin.upkeep();
    expect(seen.slice(1).every((n) => n === 0)).toBe(true);
    await r.agent.close();
  });
});
