import { describe, expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore,
  type Inbox,
  type Stream,
} from "@rien7/agent-inbox";
import { createAgent, memoryKv } from "../src/index.ts";
import {
  kvWatchStore,
  memoryWatchStore,
  type Watch,
  type WatchesOptions,
  type WatchLook,
  watches,
} from "../src/plugins/watches.ts";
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
const chat = (): Stream => ({
  id: "chat",
  kind: "chat",
  members: [P, { id: "a", kind: "agent" }],
  bindings: [],
});
const say = (inbox: Inbox, text: string) =>
  inbox.append("chat", { author: "p", body: { text } }, { basis: null });
const byWatch = async (inbox: Inbox) =>
  (await inbox.history("chat", { limit: 50 })).filter(
    (e) => e.author.id === "watch",
  );
const soon = (ms: number) => new Date(Date.now() + ms).toISOString();

async function rig(o: WatchesOptions = {}) {
  const inbox = createInbox({ store: createMemoryStore() });
  await inbox.saveStream(chat());
  const runtime = scriptedAdapter();
  const plugin = watches({ store: memoryWatchStore(), ...o });
  const agent = await createAgent({
    id: "a",
    inbox,
    runtime,
    chat: "chat",
    plugins: [plugin],
    ...fast,
  });
  await agent.start();
  const turn = async () => {
    await say(inbox, "看着点");
    await until(() => agent.run.current()?.state === "active", "turn");
  };
  const end = () =>
    runtime.conversations
      .get("agent:a")
      ?.driver.emit({ kind: "turn_ended", outcome: "completed" });
  return { inbox, agent, plugin, turn, end };
}

describe("watches", () => {
  test("the agent's: when due, what it watches and what is the case now, as the watch clock, for a screen", async () => {
    const looked: Watch[] = [];
    const r = await rig({
      wake: "screen",
      look: async (w) => {
        looked.push(w);
        return { text: "快递还在派送中" };
      },
    });
    await r.turn();
    const set = await r.agent.call("watch", {
      at: soon(80),
      about: "看看快递到了没有",
    });
    expect(set.result).toMatchObject({ ok: true });
    r.end();
    await until(async () => (await byWatch(r.inbox)).length === 1, "due");
    const [e] = await byWatch(r.inbox);
    expect(e?.text).toBe("看看快递到了没有\n\n快递还在派送中");
    expect(e?.kind).toBe("event");
    expect(e?.wake).toBe("screen");
    expect(e?.data).toMatchObject({ by: "agent", watch: looked[0]?.id });
    expect(looked[0]).toMatchObject({ by: "agent", stream: "chat" });
    expect(await r.plugin.list()).toEqual([]);
    await r.agent.close();
  });

  test("by default it wakes the agent as something that happened", async () => {
    const r = await rig();
    await r.plugin.set({
      id: "h",
      stream: "chat",
      at: soon(10),
      about: "看看",
    });
    await until(async () => (await byWatch(r.inbox)).length === 1, "due");
    expect((await byWatch(r.inbox))[0]?.wake).toBe("auto");
    await r.agent.close();
  });

  test("the host's: `again` keeps it, `skip` says nothing this time, null drops it unsaid, setting it again moves it", async () => {
    const seen: WatchLook[] = [
      { text: "一", again: soon(150) },
      { skip: true, again: soon(250) },
      null as unknown as WatchLook,
    ];
    const r = await rig({ look: async () => seen.shift() ?? null });
    await r.plugin.set({
      id: "due:x",
      stream: "chat",
      at: soon(40),
      about: "截止时间",
      of: "x",
    });
    await until(async () => (await byWatch(r.inbox)).length === 1, "first");
    const [kept] = await r.plugin.list();
    expect(kept).toMatchObject({ id: "due:x", by: "host", of: "x" });
    await until(async () => (await r.plugin.list()).length === 0, "dropped");
    expect(await byWatch(r.inbox)).toHaveLength(1);

    await r.plugin.set({
      id: "due:y",
      stream: "chat",
      at: soon(60_000),
      about: "以后",
    });
    await r.plugin.set({
      id: "due:y",
      stream: "chat",
      at: soon(30),
      about: "现在",
    });
    seen.push({ text: "到了" });
    await until(async () => (await byWatch(r.inbox)).length === 2, "moved");
    expect((await byWatch(r.inbox))[1]?.text).toBe("现在\n\n到了");
    await r.agent.close();
  });

  test("the agent lists and cancels only its own; the host cancels any", async () => {
    const r = await rig();
    await r.plugin.set({
      id: "h",
      stream: "chat",
      at: soon(60_000),
      about: "host",
    });
    await r.turn();
    const mine = await r.agent.call("watch", {
      at: soon(60_000),
      about: "mine",
    });
    const id = (mine.result as { value: Watch }).value.id;
    const listed = await r.agent.call("watch_list", {});
    expect(
      (listed.result as { value: Watch[] }).value.map((w) => w.id),
    ).toEqual([id]);
    const no = await r.agent.call("watch_cancel", { id: "h" });
    expect(no.result).toMatchObject({ ok: false });
    expect(await r.plugin.list()).toHaveLength(2);
    await r.plugin.cancel(id);
    expect((await r.plugin.list()).map((w) => w.id)).toEqual(["h"]);
    r.end();
    await r.agent.close();
  });

  test("a look that throws is tried again later; nothing is written meanwhile", async () => {
    let n = 0;
    const r = await rig({
      retryMs: 40,
      look: async () => {
        if (++n === 1) throw new Error("down");
        return { text: "好了" };
      },
    });
    await r.plugin.set({
      id: "h",
      stream: "chat",
      at: soon(10),
      about: "看看",
    });
    await until(async () => (await byWatch(r.inbox)).length === 1, "retried");
    expect(n).toBe(2);
    await r.agent.close();
  });

  test("they survive a restart: one that came due while down is looked at on start", async () => {
    const kv = memoryKv();
    const store = kvWatchStore(kv, "watches");
    const first = await rig({ store });
    await first.plugin.set({
      id: "h",
      stream: "chat",
      at: soon(50),
      about: "醒来看看",
    });
    await first.agent.close();
    await new Promise((res) => setTimeout(res, 80));
    expect(await store.all()).toHaveLength(1);

    const second = await rig({ store });
    await until(
      async () => (await byWatch(second.inbox)).length === 1,
      "on start",
    );
    expect(await store.all()).toEqual([]);
    await second.agent.close();
  });

  test("a host watch is set only once set up, and only at a time", async () => {
    const w = watches();
    await expect(
      w.set({ id: "h", stream: "chat", at: soon(10), about: "x" }),
    ).rejects.toThrow("not set up");
    const r = await rig();
    await expect(
      r.plugin.set({ id: "h", stream: "chat", at: "soon", about: "x" }),
    ).rejects.toThrow("not a time");
    await r.agent.close();
  });
});
