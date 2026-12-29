/** The memory plugin over more spaces than the agent's own, shared between agents. */
import { expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore as createInboxStore,
} from "@rien7/agent-inbox";
import {
  createMemoryStore,
  type NamedSpace,
  openMemory,
} from "@rien7/agent-memory";
import { createAgent } from "../src/index.ts";
import { memory } from "../src/plugins/memory.ts";
import { scriptedAdapter } from "../src/testing.ts";

const until = async (cond: () => boolean, what: string, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};
const owner = {
  kind: "owner" as const,
  id: "o",
  author: "owner" as const,
  at: "2026-12-25T00:00:00.000Z",
};

async function agentOf(id: string, spaces: () => readonly NamedSpace[]) {
  const inbox = createInbox({ store: createInboxStore() });
  await inbox.saveStream({
    id: "chat",
    kind: "chat",
    members: [
      { id: "p", kind: "person" },
      { id, kind: "agent" },
    ],
    bindings: [],
  });
  const runtime = scriptedAdapter();
  const own = openMemory({ store: createMemoryStore() });
  await own.write("MEMORY.md", `- notes of ${id}`, owner);
  const notes = memory({ space: own, spaces, upkeep: false });
  const agent = await createAgent({
    id,
    inbox,
    runtime,
    chat: "chat",
    plugins: [notes],
    wake: { quietMs: 5, maxWaitMs: 20 },
    run: { noticeMs: 5, tickMs: 0 },
  });
  await agent.start();
  const conv = () => {
    const c = runtime.conversations.get(`agent:${id}`);
    if (!c) throw new Error("not attached");
    return c;
  };
  return {
    agent,
    notes,
    opening: () => JSON.stringify(conv().host.opens[0]?.opening),
    call: async (name: string, input: object) =>
      (await conv().call(name, input)).result,
    /** What the model reads in a turn that begins now. */
    async turn() {
      await inbox.append(
        "chat",
        { author: "p", body: { text: "hi" } },
        { basis: null },
      );
      await until(() => agent.run.current()?.state === "active", "a turn");
      return conv().sent().at(-1) as string;
    },
    async end() {
      conv().driver.emit({ kind: "turn_ended", outcome: "completed" });
      await until(() => agent.run.current() === null, "idle");
    },
  };
}

test("two agents on one space: each hears of the other's changes to what it read, and the person's lines stand", async () => {
  const space = openMemory({ store: createMemoryStore() });
  await space.write("MEMORY.md", "- keep it under budget", owner);
  let list: NamedSpace[] = [{ name: "shared", space, about: "both of them" }];
  const a = await agentOf("a", () => list);
  const b = await agentOf("b", () => list);
  await a.turn();
  await b.turn();
  expect(a.opening()).toContain("- notes of a");
  expect(a.opening()).toContain("- shared: both of them");
  expect(a.opening()).toContain("as `space`");
  expect(a.opening()).not.toContain("under budget");

  // One reads through the tool, the other is given it by a tool of the host's.
  await a.call("memory_read", { key: "MEMORY.md", space: "shared" });
  expect(await b.notes.read("shared", "MEMORY.md")).toMatchObject({
    content: "- keep it under budget",
  });
  expect(
    await b.call("memory_write", {
      key: "MEMORY.md",
      content: "- keep it under budget\n- booked the hall",
      space: "shared",
    }),
  ).toMatchObject({ ok: true });
  expect(
    await b.call("memory_edit", {
      key: "MEMORY.md",
      old: "under budget",
      new: "nice",
      space: "shared",
    }),
  ).toMatchObject({ error: { code: "denied" } });
  await a.end();
  await b.end();
  expect(await a.turn()).toContain("MEMORY.md now: - booked the hall");
  expect(await b.turn()).not.toContain("booked the hall");

  // Gone, it can no longer be named, and nothing more is told of it.
  list = [];
  expect(
    await a.call("memory_read", { key: "MEMORY.md", space: "shared" }),
  ).toMatchObject({ error: { code: "not_found" } });
  expect(await a.notes.read("shared", "MEMORY.md")).toBeNull();
  await a.agent.close();
  await b.agent.close();
});

test("without spaces the plugin is as it was", async () => {
  const plain = memory({ upkeep: false });
  expect(await plain.read("shared", "MEMORY.md")).toBeNull();
  const inbox = createInbox({ store: createInboxStore() });
  const agent = await createAgent({
    id: "a",
    inbox,
    runtime: scriptedAdapter(),
    plugins: [plain],
  });
  const read = agent.tools().find((t) => t.tool.name === "memory_read");
  expect(JSON.stringify(read?.tool.input.json())).not.toContain('"space"');
  await agent.close();
});
