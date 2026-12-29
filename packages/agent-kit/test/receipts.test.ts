import { describe, expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore,
  type Inbox,
  type Stream,
} from "@rien7/agent-inbox";
import { defineTool, fail, ok, s } from "@rien7/agent-tools";
import {
  type AgentPlugin,
  createAgent,
  createReceipts,
  type KeyValue,
  memoryKv,
  prefixKv,
} from "../src/index.ts";
import { scriptedAdapter } from "../src/testing.ts";

const until = async (cond: () => boolean, what: string, ms = 2_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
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
    { id: "a", kind: "agent" },
  ],
  bindings: [],
};

function work() {
  const ran: { tool: string; key?: string }[] = [];
  let failNext: "timeout" | "unavailable" | null = null;
  const tool = (
    name: string,
    extra: Record<string, unknown> = {},
    effect: "read" | "write" = "write",
  ) =>
    defineTool({
      name,
      description: "Do it.",
      input: s.object({ x: s.string(), note: s.string().optional() }),
      effect,
      ...extra,
      run: ({ x }, c) => {
        ran.push({ tool: name, ...(c.call.key ? { key: c.call.key } : {}) });
        if (failNext) {
          const code = failNext;
          failNext = null;
          return fail(code, "no");
        }
        return ok({ x }, `did ${x}`);
      },
    });
  const plugin: AgentPlugin = {
    name: "work",
    setup: () => ({
      tools: [
        {
          tools: [
            tool("send"),
            tool("look", {}, "read"),
            tool("bump", { idempotent: true }),
            tool("again", { callKey: false }),
            tool("bill", {
              callKey: (i: { x: string }) => i.x,
            }),
          ],
          scope: () => ({}),
        },
      ],
    }),
  };
  return {
    plugin,
    ran,
    failWith: (c: "timeout" | "unavailable") => {
      failNext = c;
    },
  };
}

async function boot(inbox: Inbox, store: KeyValue, w: ReturnType<typeof work>) {
  const runtime = scriptedAdapter();
  const agent = await createAgent({
    id: "a",
    inbox,
    runtime,
    chat: "chat",
    store,
    plugins: [w.plugin],
    ...fast,
  });
  await agent.start();
  return { agent, runtime, c: () => runtime.conversations.get("agent:a") };
}

async function rig() {
  const inbox = createInbox({ store: createMemoryStore() });
  await inbox.saveStream(chat);
  const store = memoryKv();
  const w = work();
  const b = await boot(inbox, store, w);
  await inbox.append(
    "chat",
    { author: "p", body: { text: "go" } },
    { basis: null },
  );
  await until(() => b.agent.run.current()?.state === "active", "turn");
  return { inbox, store, w, ...b };
}

describe("receipts", () => {
  test("the same write twice in a turn runs once; the key is stable; other input runs", async () => {
    const r = await rig();
    const first = await r.agent.call("send", { x: "1" });
    expect(first.text).toBe("did 1");
    const second = await r.agent.call("send", { x: "1" });
    expect(second.result).toMatchObject({ ok: true, value: { x: "1" } });
    expect(second.text).toContain("already ran in this turn");
    expect(r.w.ran.filter((x) => x.tool === "send")).toHaveLength(1);
    expect(r.w.ran[0]?.key).toMatch(/^a:.+:send\|/);
    await r.agent.call("send", { x: "2" });
    expect(r.w.ran.filter((x) => x.tool === "send")).toHaveLength(2);
    // Reads, idempotent tools and callKey: false keep none.
    for (const t of ["look", "bump", "again"]) {
      await r.agent.call(t, { x: "1" });
      await r.agent.call(t, { x: "1" });
      expect(r.w.ran.filter((x) => x.tool === t)).toHaveLength(2);
    }
    // The tool's own key: other input, the same work.
    await r.agent.call("bill", { x: "inv-7", note: "a" });
    const b2 = await r.agent.call("bill", { x: "inv-7", note: "b" });
    expect(b2.text).toContain("already ran");
    expect(r.w.ran.filter((x) => x.tool === "bill")).toHaveLength(1);
    await r.agent.close();
  });

  test("a failure keeps no receipt; a timeout may have happened: told once, then it runs", async () => {
    const r = await rig();
    r.w.failWith("unavailable");
    await r.agent.call("send", { x: "1" });
    expect((await r.agent.call("send", { x: "1" })).text).toBe("did 1");
    r.w.failWith("timeout");
    await r.agent.call("send", { x: "t" });
    const told = await r.agent.call("send", { x: "t" });
    expect(told.result).toMatchObject({
      ok: false,
      error: { code: "unavailable" },
    });
    expect(told.text).toContain("may have taken effect");
    expect((await r.agent.call("send", { x: "t" })).text).toBe("did t");
    await r.agent.close();
  });

  test("a big result is kept as its text, cut", async () => {
    const r = await rig();
    const x = "y".repeat(5_000);
    await r.agent.call("send", { x });
    const again = await r.agent.call("send", { x });
    expect(again.result).toMatchObject({ ok: true, value: null });
    expect(again.text).toContain("already ran in this turn");
    expect(again.text).toContain("(cut: 5004 characters in all)");
    expect(r.w.ran.filter((c) => c.tool === "send")).toHaveLength(1);
    await r.agent.close();
  });

  test("a new turn starts afresh", async () => {
    const r = await rig();
    await r.agent.call("send", { x: "1" });
    await r.agent.call("message_post", { text: "ok" });
    r.c()?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => r.agent.run.current() === null, "idle");
    await r.inbox.append(
      "chat",
      { author: "p", body: { text: "again" } },
      { basis: null },
    );
    await until(() => r.agent.run.current()?.state === "active", "turn 2");
    expect((await r.agent.call("send", { x: "1" })).text).toBe("did 1");
    await r.agent.close();
  });

  test("after a restart the resumed turn replays what was done, flags what was cut off, and its new session is told", async () => {
    const r = await rig();
    await r.agent.call("send", { x: "1" });
    await r.agent.call("send", { x: "2" });
    // The crashed process had started the second and never recorded it.
    const rec = (await r.store.get("kv/a/receipts/turn")) as {
      turn: string;
      calls: Record<string, { input: string; state: string; by: string }>;
    };
    const cut = Object.values(rec.calls).find((c) => c.input.includes('"2"'));
    if (!cut) throw new Error("no receipt");
    cut.state = "started";
    cut.by = "gone";
    await r.store.put("kv/a/receipts/turn", rec);
    await r.agent.close();

    const w2 = work();
    const b = await boot(r.inbox, r.store, w2);
    await until(() => (b.c()?.sent().length ?? 0) === 1, "resumed");
    expect(b.agent.run.current()?.id).toBe(rec.turn);
    const again = await b.agent.call("send", { x: "1" });
    expect(again.text).toContain("already ran in this turn");
    expect(w2.ran).toHaveLength(0);
    const told = await b.agent.call("send", { x: "2" });
    expect(told.result).toMatchObject({ error: { code: "unavailable" } });
    const turn = { agent: "a", conversation: "agent:a", turn: rec.turn };
    const opening = (t: typeof turn) =>
      createReceipts(prefixKv(r.store, "kv/a/receipts/"), { agent: "a" })
        .source(() => t)
        .blocks({
          conversation: "agent:a",
          now: new Date().toISOString(),
          opening: { reason: "new", warm: false },
        });
    // A session that has to open during the turn is told what it did.
    const text = (await opening(turn)).map((x) => x.text).join("\n");
    expect(text).toContain("This turn went on in a new session");
    expect(text).toContain("✓ send");
    expect(text).toContain("? send");
    expect(await opening({ ...turn, turn: "other" })).toEqual([]);
    expect((await b.agent.call("send", { x: "2" })).text).toBe("did 2");
    expect(w2.ran).toHaveLength(1);
    await b.agent.close();
  });
});

describe("receipts of a single call (`once`)", () => {
  const scope = { agent: "a", conversation: "c", turn: "t" };
  const ctx = {
    call: { id: "1", tool: "send" },
    scope: {},
    signal: new AbortController().signal,
    invoke: async () => ok(null),
  };
  const make = (run: () => ReturnType<typeof ok> | ReturnType<typeof fail>) => {
    let n = 0;
    const tool = defineTool({
      name: "send",
      description: "Do it.",
      input: s.object({}),
      effect: "write",
      run: () => {
        n++;
        return run();
      },
    });
    return { tool, ran: () => n };
  };
  const by = (kv: KeyValue, instance: string) =>
    createReceipts(kv, { agent: "a", once: true, instance });

  test("what it came to is given back as it was, a failure too, and it does not run again", async () => {
    for (const run of [
      () => ok({ x: 1 }, "did it"),
      () => fail("unavailable", "no"),
      () => {
        throw new Error("broke");
      },
    ]) {
      const kv = memoryKv();
      const m = make(run);
      const first = await by(kv, "p1")
        .run(m.tool, {}, ctx, scope)
        .catch(() => null);
      const again = await by(kv, "p2").run(m.tool, {}, ctx, scope);
      expect(m.ran()).toBe(1);
      if (first) expect(again).toEqual(first);
      else
        expect(again).toMatchObject({
          error: { code: "internal", message: "broke" },
        });
      await by(kv, "p2").clear();
      expect(kv.data.size).toBe(0);
    }
  });

  test("cut off, it is never run again; coming back after it was cleared leaves nothing", async () => {
    const kv = memoryKv();
    const m = make(() => fail("timeout", "slow"));
    await by(kv, "p1").run(m.tool, {}, ctx, scope);
    for (let i = 0; i < 2; i++) {
      const r = await by(kv, "p2").run(m.tool, {}, ctx, scope);
      expect(r).toMatchObject({ error: { code: "unavailable" } });
    }
    expect(m.ran()).toBe(1);

    const late = memoryKv();
    const receipts = by(late, "p1");
    const slow = make(() => ok(null));
    const gate = Promise.withResolvers<void>();
    const tool = {
      ...slow.tool,
      run: async () => {
        await gate.promise;
        return ok(null);
      },
    };
    const running = receipts.run(tool, {}, ctx, scope);
    await until(() => late.data.size === 1, "started");
    await receipts.clear();
    gate.resolve();
    await running;
    expect(late.data.size).toBe(0);
  });
});
