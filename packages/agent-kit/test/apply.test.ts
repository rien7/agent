import { describe, expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore,
  type Inbox,
  type InboxStore,
  type Stream,
} from "@rien7/agent-inbox";
import {
  defineTool,
  fail,
  holdWhen,
  ok,
  s,
  type Tool,
  type ToolPolicy,
  type ToolResult,
} from "@rien7/agent-tools";
import {
  type Approve,
  answerAsk,
  asksIn,
  createAgent,
  type InboxApproveOptions,
  inboxApprove,
  type KeyValue,
  kitDefaults,
  memoryKv,
  routeApprove,
  type TurnScope,
} from "../src/index.ts";
import { crew } from "../src/plugins/crew.ts";
import { reminders } from "../src/plugins/reminders.ts";
import { scriptedAdapter } from "../src/testing.ts";

const until = async (
  cond: () => boolean | Promise<boolean>,
  what: string,
  ms = 1_500,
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
const chat = (agent: string): Stream => ({
  id: "chat",
  kind: "chat",
  members: [
    { id: "p", kind: "person" },
    { id: "q", kind: "person" },
    { id: agent, kind: "agent" },
  ],
  bindings: [],
});

interface Ran {
  text: string;
  turn: string;
  key?: string;
}
/** A tool that records its runs; `gate` holds one open, `fails` fails it. */
function work() {
  const ran: Ran[] = [];
  const o: { gate?: Promise<void>; fails?: boolean } = {};
  const save = defineTool({
    name: "save",
    description: "Save a note.",
    input: s.object({ text: s.string() }),
    effect: "write",
    run: async ({ text }, c: { scope: TurnScope; call: { key?: string } }) => {
      ran.push({
        text,
        turn: c.scope.turn,
        ...(c.call.key ? { key: c.call.key } : {}),
      });
      await o.gate;
      return o.fails
        ? fail("unavailable", "the disk is full")
        : ok({ text }, `saved ${text}`);
    },
  });
  return { ran, save, set: (x: typeof o) => Object.assign(o, x) };
}
const hold = (o: { everyTime?: boolean; name?: string } = {}) =>
  holdWhen<TurnScope>({
    match: (t) => t.name === (o.name ?? "save"),
    reason: "writes are confirmed",
    apply: "on_answer",
    ...(o.everyTime ? { everyTime: true } : {}),
  });

interface Boot {
  store: InboxStore;
  kv: KeyValue;
  tools: readonly Tool<TurnScope>[];
  policies?: readonly ToolPolicy<TurnScope>[];
  approve?: Partial<InboxApproveOptions>;
  wrap?: (a: Approve) => Approve;
  discover?: boolean;
}
/** A process: its inbox, approver and agent over what is durable. */
async function boot(o: Boot) {
  const inbox = createInbox({ store: o.store });
  if (!(await inbox.stream("chat"))) await inbox.saveStream(chat("a"));
  const approvals = inboxApprove({ inbox, store: o.kv, ...o.approve });
  const runtime = scriptedAdapter();
  const agent = await createAgent({
    id: "a",
    inbox,
    runtime,
    chat: "chat",
    tools: o.discover
      ? [{ tools: o.tools, scope: (t) => t, exposure: "discover" }]
      : o.tools,
    calls: { policies: o.policies ?? [hold()] },
    approve: (o.wrap ?? ((a) => a))(approvals.approve),
    ...fast,
  });
  await agent.start();
  return {
    inbox,
    agent,
    c: () => runtime.conversations.get("agent:a"),
    async turn() {
      await inbox.append(
        "chat",
        { author: "p", body: { text: "go" }, mentions: ["a"] },
        { basis: null },
      );
      await until(() => agent.run.current()?.state === "active", "turn");
    },
    async end() {
      runtime.conversations
        .get("agent:a")
        ?.driver.emit({ kind: "turn_ended", outcome: "completed" });
      await until(() => agent.run.current() === null, "idle");
    },
    async stop() {
      await agent.close();
      approvals.close();
    },
  };
}
type Process = Awaited<ReturnType<typeof boot>>;

const open = async (inbox: Inbox, stream = "chat") =>
  (await asksIn(inbox, stream)).filter((a) => a.decision.state === "open");
const reply = async (inbox: Inbox, choice: string, by = "p", seq?: number) => {
  const all = await asksIn(inbox, "chat");
  const a = seq === undefined ? all.at(-1) : all.find((x) => x.seq === seq);
  if (!a) throw new Error("no ask");
  await answerAsk(inbox, "chat", { ask: a.ask, seq: a.seq, by, choice });
};
const told = async (inbox: Inbox, stream = "chat") =>
  (await inbox.history(stream, { after: 0, limit: 200 })).filter(
    (e) => e.data?.applied !== undefined,
  );
/** What is still kept for held calls. */
const kept = (kv: ReturnType<typeof memoryKv>) =>
  [...kv.data.keys()].filter((k) => /^(held|apply|applied)\|/.test(k));

const setup = (o: Partial<Boot> = {}) => {
  const w = work();
  const kv = memoryKv();
  const durable = { store: createMemoryStore(), kv, tools: [w.save], ...o };
  return {
    w,
    kv,
    start: (more: Partial<Boot> = {}) => boot({ ...durable, ...more }),
  };
};
async function held(p: Process, input: unknown = { text: "x" }) {
  await p.turn();
  const out = await p.agent.call("save", input);
  expect(out.result).toMatchObject({ ok: false, error: { code: "held" } });
  return out;
}

describe("a held call run on its answer", () => {
  test("allowed: run once in the scope it was made in, whatever turn runs by then; the outcome is told and nothing stays kept", async () => {
    const r = setup();
    const p = await r.start();
    const out = await held(p);
    expect(out.text).toContain("this call is run as you made it");
    expect(out.text).not.toContain("then call it again");
    const first = p.agent.run.current()?.id as string;
    const [ask] = await open(p.inbox);
    expect(ask?.ask.apply).toBe(true);
    await p.agent.call("message_post", { text: "asked" });
    await p.end();
    await p.turn();
    expect(p.agent.run.current()?.id).not.toBe(first);

    await reply(p.inbox, "allow");
    await until(async () => (await told(p.inbox)).length === 1, "told");
    expect(r.w.ran).toHaveLength(1);
    expect(r.w.ran[0]).toMatchObject({ text: "x", turn: first });
    expect(r.w.ran[0]?.key).toStartWith(`a:${first}:save|`);
    const [entry] = await told(p.inbox);
    expect(entry).toMatchObject({
      kind: "message",
      author: { id: "approvals" },
      data: { applied: ask?.ask.id, tool: "save", ok: true },
    });
    expect(entry?.text).toContain("saved x");
    await until(() => kept(r.kv).length === 0, "nothing kept");
    // The answer was for that call: the next one is asked again.
    expect((await p.agent.call("save", { text: "x" })).result).toMatchObject({
      error: { code: "held" },
    });
    await p.stop();
  });

  test("the outcome wakes the agent", async () => {
    const r = setup();
    const gate = Promise.withResolvers<void>();
    r.w.set({ gate: gate.promise });
    const p = await r.start();
    await held(p);
    await p.agent.call("message_post", { text: "asked" });
    await p.end();
    await reply(p.inbox, "allow");
    await until(() => p.agent.run.current()?.state === "active", "the reply");
    // Before the outcome: the same call is not made twice.
    const again = await p.agent.call("save", { text: "x" });
    expect(again.text).toContain("is being run");
    await p.agent.call("message_post", { text: "ok" });
    await p.end();
    const turns = p.c()?.sent().length ?? 0;
    gate.resolve();
    await until(() => (p.c()?.sent().length ?? 0) > turns, "woken");
    expect(p.c()?.sent().at(-1)).toContain("saved x");
    expect(r.w.ran).toHaveLength(1);
    await p.stop();
  });

  test("answered while no process ran: run when the next starts, once", async () => {
    const r = setup();
    const one = await r.start();
    await held(one);
    await one.stop();
    await reply(one.inbox, "allow");
    await sleep(20);
    expect(r.w.ran).toHaveLength(0);
    const two = await r.start();
    await until(async () => (await told(two.inbox)).length === 1, "told");
    expect(r.w.ran.map((x) => x.text)).toEqual(["x"]);
    await two.stop();
    const three = await r.start();
    await sleep(40);
    expect(r.w.ran).toHaveLength(1);
    expect(await told(three.inbox)).toHaveLength(1);
    expect(kept(r.kv)).toEqual([]);
    await three.stop();
  });

  test("two answers: the first in the stream decides, either way", async () => {
    const r = setup();
    const p = await r.start();
    await held(p);
    await Promise.all([
      reply(p.inbox, "allow", "p"),
      reply(p.inbox, "deny", "q"),
      reply(p.inbox, "allow", "q"),
    ]);
    const [a] = await asksIn(p.inbox, "chat");
    const won = a?.decision.state === "answered" ? a.decision.choice : "";
    expect(won).toBe("allow");
    await until(async () => (await told(p.inbox)).length === 1, "told");
    await sleep(30);
    expect(r.w.ran).toHaveLength(1);
    expect(await told(p.inbox)).toHaveLength(1);

    await p.agent.call("save", { text: "y" });
    await reply(p.inbox, "deny", "q");
    await reply(p.inbox, "allow", "p");
    await sleep(40);
    expect(r.w.ran).toHaveLength(1);
    // Refused as today: read by the retry, once, and its input is not kept meanwhile.
    expect(JSON.stringify(kept(r.kv))).not.toContain('"y"');
    expect((await p.agent.call("save", { text: "y" })).result).toMatchObject({
      error: { code: "denied" },
    });
    await p.stop();
  });

  test("a failure is told as the outcome, and not tried again", async () => {
    const r = setup();
    r.w.set({ fails: true });
    const one = await r.start();
    await held(one);
    await reply(one.inbox, "allow");
    await until(async () => (await told(one.inbox)).length === 1, "told");
    const [entry] = await told(one.inbox);
    expect(entry?.data).toMatchObject({ ok: false, error: "unavailable" });
    expect(entry?.text).toContain("the disk is full");
    await one.stop();
    const two = await r.start();
    await sleep(40);
    expect(r.w.ran).toHaveLength(1);
    expect(await told(two.inbox)).toHaveLength(1);
    await two.stop();
  });

  test("policies are read again: one that denies by then wins, and a new hold is covered by the answer", async () => {
    const r = setup();
    const one = await r.start();
    await held(one);
    await one.stop();
    await reply(one.inbox, "allow");
    const two = await r.start({
      policies: [hold(), { id: "closed", before: () => ({ deny: "closed" }) }],
    });
    await until(async () => (await told(two.inbox)).length === 1, "told");
    expect(r.w.ran).toHaveLength(0);
    expect((await told(two.inbox))[0]).toMatchObject({
      data: { ok: false, error: "denied" },
    });
    await two.stop();

    const n = setup();
    const three = await n.start();
    await held(three);
    await three.stop();
    await reply(three.inbox, "allow");
    const four = await n.start({
      policies: [
        hold(),
        holdWhen({ match: () => true, reason: "new", everyTime: true }),
      ],
    });
    await until(async () => (await told(four.inbox)).length === 1, "told");
    expect(n.w.ran).toHaveLength(1);
    expect(await open(four.inbox)).toHaveLength(0);
    await four.stop();
  });

  test("cut off while it ran: never run again; the agent is told it may have happened", async () => {
    const r = setup();
    r.w.set({ gate: new Promise<void>(() => {}) });
    const one = await r.start();
    await held(one);
    await reply(one.inbox, "allow");
    await until(() => r.w.ran.length === 1, "running");
    await one.stop();
    expect(await told(one.inbox)).toHaveLength(0);
    const two = await r.start();
    await until(async () => (await told(two.inbox)).length === 1, "told");
    expect((await told(two.inbox))[0]?.text).toContain("may have taken effect");
    expect(r.w.ran).toHaveLength(1);
    expect(kept(r.kv)).toEqual([]);
    await two.stop();
  });

  for (const fails of [false, true])
    test(`run (${fails ? "failed" : "done"}) but not told: the next start tells it from the receipt, without running it`, async () => {
      const r = setup();
      r.w.set({ fails });
      const one = await r.start({
        wrap: (a) =>
          Object.assign((x: Parameters<Approve>[0]) => a(x), {
            applies: ((agent, run) =>
              a.applies?.(agent, (h, o) =>
                run(h, {
                  ...o,
                  tell: async () => {
                    throw new Error("crashed");
                  },
                }),
              ) as () => void) as NonNullable<Approve["applies"]>,
          }),
      });
      await held(one);
      await reply(one.inbox, "allow");
      await until(() => r.w.ran.length === 1, "ran");
      await sleep(20);
      await one.stop();
      expect(await told(one.inbox)).toHaveLength(0);
      const two = await r.start();
      await until(async () => (await told(two.inbox)).length === 1, "told");
      expect((await told(two.inbox))[0]?.text).toContain(
        fails ? "the disk is full" : "saved x",
      );
      expect(r.w.ran).toHaveLength(1);
      await two.stop();
    });

  /** A clock the approver reads; what it waits for by timer is real. */
  const HOUR = 60 * 60_000;
  const clock = () => {
    let ahead = 0;
    return {
      now: () => Date.now() + ahead,
      skip: (ms: number) => {
        ahead += ms;
      },
    };
  };
  const expiries = async (inbox: Inbox) =>
    (await inbox.history("chat", { after: 0, limit: 200 })).filter(
      (e) => e.data?.expired !== undefined,
    );

  test("an answer inside `applyMs` runs it; the default is a day", async () => {
    expect(kitDefaults.approvals.applyMs).toBe(24 * HOUR);
    const t = clock();
    const r = setup({ approve: { now: t.now } });
    const p = await r.start();
    await held(p);
    t.skip(23 * HOUR);
    await reply(p.inbox, "allow");
    await until(async () => (await told(p.inbox)).length === 1, "told");
    expect(r.w.ran).toHaveLength(1);
    expect(await expiries(p.inbox)).toHaveLength(0);
    await p.stop();
  });

  test("past it, while a process runs: closed and dropped then; a later answer runs nothing; told once", async () => {
    const r = setup({ approve: { applyMs: 60 } });
    const p = await r.start();
    await held(p);
    await until(async () => (await expiries(p.inbox)).length === 1, "expired");
    const [ask] = await asksIn(p.inbox, "chat");
    expect(ask?.ask.done).toBe("closed");
    expect(ask?.decision.state).toBe("closed");
    const [entry] = await expiries(p.inbox);
    expect(entry).toMatchObject({
      kind: "message",
      data: { expired: ask?.ask.id, tool: "save" },
    });
    expect(entry?.text).toContain("Call it again if it is still wanted");
    await until(() => kept(r.kv).length === 0, "dropped");
    await reply(p.inbox, "always");
    await sleep(40);
    expect(r.w.ran).toHaveLength(0);
    expect(await told(p.inbox)).toHaveLength(0);
    expect(await expiries(p.inbox)).toHaveLength(1);
    expect((await asksIn(p.inbox, "chat"))[0]?.ask.done).toBe("closed");
    // Nothing was granted, and the same call is a new one.
    expect((await p.agent.call("save", { text: "x" })).result).toMatchObject({
      error: { code: "held" },
    });
    expect(await asksIn(p.inbox, "chat")).toHaveLength(2);
    await p.stop();
  });

  for (const answered of ["not answered", "answered in time", "answered late"])
    test(`past it by the next start (${answered}): closed, told once, not run`, async () => {
      const t = clock();
      const r = setup({ approve: { now: t.now } });
      const one = await r.start();
      await held(one);
      await one.stop();
      if (answered === "answered in time") await reply(one.inbox, "allow");
      t.skip(25 * HOUR);
      if (answered === "answered late") await reply(one.inbox, "allow");
      const two = await r.start();
      await until(async () => (await expiries(two.inbox)).length === 1, "told");
      await until(() => kept(r.kv).length === 0, "dropped");
      await sleep(30);
      expect((await asksIn(two.inbox, "chat"))[0]?.ask.done).toBe("closed");
      await two.stop();
      const three = await r.start();
      await sleep(30);
      expect(r.w.ran).toHaveLength(0);
      expect(await told(three.inbox)).toHaveLength(0);
      expect(await expiries(three.inbox)).toHaveLength(1);
      await three.stop();
    });

  test("past it, and its agent does not come back: the approver alone closes the ask", async () => {
    const t = clock();
    const r = setup({ approve: { now: t.now } });
    const one = await r.start();
    await held(one);
    await one.stop();
    t.skip(25 * HOUR);
    const alone = inboxApprove({ inbox: one.inbox, store: r.kv, now: t.now });
    await alone.ready;
    expect((await asksIn(one.inbox, "chat"))[0]?.ask.done).toBe("closed");
    expect(await expiries(one.inbox)).toHaveLength(1);
    expect(kept(r.kv)).toEqual([]);
    alone.close();
  });

  test("one that began before it expired is not called expired: it may have taken effect", async () => {
    const t = clock();
    const r = setup({ approve: { now: t.now } });
    r.w.set({ gate: new Promise<void>(() => {}) });
    const one = await r.start();
    await held(one);
    await reply(one.inbox, "allow");
    await until(() => r.w.ran.length === 1, "running");
    await one.stop();
    t.skip(25 * HOUR);
    const two = await r.start();
    await until(async () => (await told(two.inbox)).length === 1, "told");
    expect((await told(two.inbox))[0]?.text).toContain("may have taken effect");
    expect(await expiries(two.inbox)).toHaveLength(0);
    expect(r.w.ran).toHaveLength(1);
    await two.stop();
  });

  test("a secret is never stored: the hold is an ordinary one", async () => {
    const secret = "hush-hush";
    const token = `ghp_${"a1B2".repeat(6)}`;
    const ran: string[] = [];
    const tool = (name: string, input: Tool["input"]) =>
      defineTool({
        name,
        description: "Log in.",
        input: input as never,
        effect: "write",
        run: () => {
          ran.push(name);
          return ok(null, "in");
        },
      }) as Tool<TurnScope>;
    const r = setup({
      tools: [
        tool(
          "login",
          s.object({
            who: s.string(),
            to: s.object({ key: s.string().secret() }).optional(),
          }),
        ),
        tool("note", s.object({ text: s.string() })),
      ],
      policies: [
        holdWhen({
          match: (t) => ["login", "note"].includes(t.name),
          reason: "confirmed",
          apply: "on_answer",
        }),
      ],
    });
    const p = await r.start();
    await p.turn();
    const calls: [string, Record<string, unknown>][] = [
      ["login", { who: "me", to: { key: secret } }],
      // By the tool: this call has none in it.
      ["login", { who: "me" }],
      // Not marked, but masked wherever calls are reported.
      ["note", { text: `use ${token}` }],
    ];
    for (const [name, input] of calls) {
      const out = await p.agent.call(name, input);
      expect(out.result).toMatchObject({ error: { code: "held" } });
      expect(out.text).toContain("then call it again");
      const stored = JSON.stringify([...r.kv.data]);
      expect(stored).not.toContain(secret);
      expect(stored).not.toContain(token);
      const ask = (await open(p.inbox)).at(-1);
      expect(ask?.ask.apply).toBeUndefined();
      await reply(p.inbox, "allow");
      await sleep(20);
      const before = ran.length;
      expect((await p.agent.call(name, input)).text).toBe("in");
      expect(ran).toHaveLength(before + 1);
    }
    // With nothing to hide, it is run on the answer.
    expect((await p.agent.call("note", { text: "plain" })).text).toContain(
      "this call is run as you made it",
    );
    await p.stop();
  });

  test("waitMs: an answer inside the window lets the call itself through, and only it", async () => {
    const r = setup({ approve: { waitMs: 1_000 } });
    const p = await r.start();
    await p.turn();
    const call = p.agent.call("save", { text: "x" });
    await until(async () => (await open(p.inbox)).length === 1, "asked");
    await reply(p.inbox, "allow");
    expect((await call).text).toBe("saved x");
    await sleep(40);
    expect(r.w.ran).toHaveLength(1);
    expect(await told(p.inbox)).toHaveLength(0);
    await until(() => kept(r.kv).length === 0, "nothing kept");
    await p.stop();
  });

  test("waitMs: an answer after the window has it run", async () => {
    const r = setup({ approve: { waitMs: 10 } });
    const p = await r.start();
    await held(p);
    await reply(p.inbox, "allow");
    await until(async () => (await told(p.inbox)).length === 1, "told");
    expect(r.w.ran).toHaveLength(1);
    await p.stop();
  });

  test("always grants the tool as well; an everyTime hold has no such option", async () => {
    const r = setup();
    const p = await r.start();
    await held(p);
    await reply(p.inbox, "always");
    await until(async () => (await told(p.inbox)).length === 1, "told");
    expect((await p.agent.call("save", { text: "y" })).text).toBe("saved y");
    await p.stop();
    const e = setup({ policies: [hold({ everyTime: true })] });
    const q = await e.start();
    await held(q);
    const [a] = await open(q.inbox);
    expect(a?.ask.options.map((o) => o.id)).toEqual(["allow", "deny", "stop"]);
    await reply(q.inbox, "allow");
    await until(async () => (await told(q.inbox)).length === 1, "told");
    expect((await q.agent.call("save", { text: "x" })).result).toMatchObject({
      error: { code: "held" },
    });
    await q.stop();
  });

  test("a tool that is gone, and a call found through the catalog", async () => {
    const r = setup();
    const one = await r.start();
    await held(one);
    await one.stop();
    await reply(one.inbox, "allow");
    const two = await r.start({ tools: [] });
    await until(async () => (await told(two.inbox)).length === 1, "told");
    expect((await told(two.inbox))[0]?.data).toMatchObject({
      error: "not_found",
    });
    await two.stop();

    const c = setup({ discover: true });
    const p = await c.start();
    await p.turn();
    const out = await p.agent.call("tool_call", {
      name: "save",
      input: { text: "z" },
    });
    expect(out.result).toMatchObject({ error: { code: "held" } });
    await reply(p.inbox, "allow");
    await until(async () => (await told(p.inbox)).length === 1, "told");
    expect(c.w.ran.map((x) => x.text)).toEqual(["z"]);
    await p.stop();
  });

  test("the answer covers the call, not the calls it makes", async () => {
    const w = work();
    const outer = defineTool({
      name: "outer",
      description: "Call another.",
      input: s.object({}),
      effect: "write",
      run: (
        _i,
        c: { invoke(t: Tool<TurnScope>, i: unknown): Promise<ToolResult> },
      ) => c.invoke(w.save, { text: "inner" }),
    }) as Tool<TurnScope>;
    const r = setup({
      tools: [outer, w.save],
      policies: [hold({ name: "outer" }), hold()],
    });
    const p = await r.start();
    await p.turn();
    await p.agent.call("outer", {});
    await reply(p.inbox, "allow");
    await until(async () => (await told(p.inbox)).length === 1, "told");
    expect(w.ran).toHaveLength(0);
    expect((await told(p.inbox))[0]?.data).toMatchObject({ error: "held" });
    const [inner] = await open(p.inbox);
    // Made inside another tool, it is not one to run by itself.
    expect(inner?.ask).toMatchObject({ tool: "save" });
    expect(inner?.ask.apply).toBeUndefined();
    await p.stop();
  });

  test("an approve that cannot run them: an ordinary hold, and the text says so", async () => {
    const r = setup({ wrap: (a) => (x) => a(x) });
    const p = await r.start();
    const out = await held(p);
    expect(out.text).toContain("then call it again");
    expect((await open(p.inbox))[0]?.ask.apply).toBeUndefined();
    await reply(p.inbox, "allow");
    await sleep(30);
    expect(r.w.ran).toHaveLength(0);
    expect((await p.agent.call("save", { text: "x" })).text).toBe("saved x");
    await p.stop();
    // Wrapped with `routeApprove`, it still can.
    const k = setup({ wrap: (a) => routeApprove(a, (x) => ({ ...x })) });
    const q = await k.start();
    expect((await held(q)).text).toContain("this call is run as you made it");
    await q.stop();
  });

  test("what was kept is lost: the agent is told to call again, not left waiting", async () => {
    const r = setup();
    const one = await r.start();
    await held(one);
    await one.stop();
    r.kv.data.clear();
    await reply(one.inbox, "allow");
    const two = await r.start();
    await until(
      async () =>
        (await two.inbox.history("chat", { after: 0, limit: 50 })).some((e) =>
          e.text.includes("was allowed: call it again"),
        ),
      "told",
    );
    expect(r.w.ran).toHaveLength(0);
    await two.stop();
  });

  test("a worker's: asked in the task's origin, run as the worker, told in its task", async () => {
    const w = work();
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(chat("lead"));
    const approvals = inboxApprove({ inbox, store: memoryKv() });
    const runtime = scriptedAdapter();
    const team = crew({
      run: { wake: { quietMs: 5, maxWaitMs: 20 }, noticeMs: 5, tickMs: 0 },
      worker: { tools: [w.save], toolPolicies: [hold()] },
    });
    const lead = await createAgent({
      id: "lead",
      inbox,
      runtime,
      chat: "chat",
      plugins: [team],
      approve: approvals.approve,
      ...fast,
    });
    await lead.start();
    await inbox.append(
      "chat",
      { author: "p", body: { text: "go" }, mentions: ["lead"] },
      { basis: null },
    );
    await until(() => lead.run.current()?.state === "active", "lead turn");
    const started = await lead.call("task_start", { title: "t", brief: "do" });
    const { id } = (started.result as { value: { id: string } }).value;
    await until(() => runtime.conversations.has(`task:${id}`), "worker");
    const c = runtime.conversations.get(`task:${id}`);
    await until(() => (c?.sent().length ?? 0) === 1, "worker turn");
    expect((await c?.call("save", { text: "x" }))?.text).toContain(
      "this call is run as you made it",
    );
    await c?.call("task_report", { status: "progress", text: "waiting" });
    c?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(
      async () => (await team.crew().get(id))?.status === "waiting",
      "waiting",
    );
    await reply(inbox, "allow");
    await until(() => (c?.sent().length ?? 0) === 2, "worker woken");
    expect(c?.sent()[1]).toContain("saved x");
    expect(w.ran).toHaveLength(1);
    expect(await told(inbox)).toHaveLength(0);
    expect(await told(inbox, id)).toHaveLength(1);
    expect((await team.crew().get(id))?.status).toBe("running");
    await lead.close();
    approvals.close();
  });
});

describe("a worker's held call, and its task cancelled", () => {
  async function team(w = work()) {
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(chat("lead"));
    const kept = new Map<string, unknown>();
    const kv: KeyValue = {
      get: async (k) => structuredClone(kept.get(k)),
      put: async (k, v) =>
        void (v === undefined
          ? kept.delete(k)
          : kept.set(k, structuredClone(v))),
    };
    const approvals = inboxApprove({ inbox, store: kv });
    const runtime = scriptedAdapter();
    const plugin = crew({
      run: { wake: { quietMs: 5, maxWaitMs: 20 }, noticeMs: 5, tickMs: 0 },
      worker: { tools: [w.save], toolPolicies: [hold()] },
    });
    const lead = await createAgent({
      id: "lead",
      inbox,
      runtime,
      chat: "chat",
      store: memoryKv(),
      plugins: [plugin],
      approve: approvals.approve,
      ...fast,
      // What comes just after the stop comes before the lead wakes for it.
      wake: { quietMs: 60, maxWaitMs: 60 },
    });
    await lead.start();
    const t = await plugin
      .crew()
      .create({ title: "t", brief: "do", origin: "chat" });
    const worker = () => runtime.conversations.get(`task:${t.id}`);
    await until(() => (worker()?.sent().length ?? 0) === 1, "worker turn");
    await worker()?.call("save", { text: "x" });
    const ask = async () => (await asksIn(inbox, "chat"))[0];
    const about = async () =>
      (await inbox.history(t.id, { limit: 50 })).filter(
        (e) => e.data?.withdrawn !== undefined,
      );
    return {
      w,
      inbox,
      kv,
      approvals,
      kept,
      lead,
      plugin,
      t,
      ask,
      about,
      worker,
      leadTurns: () => runtime.conversations.get("agent:lead")?.sent() ?? [],
      cancel: () =>
        lead.cancel({ plugin: "crew", id: t.id }, { by: "p", reason: "moot" }),
      async stop() {
        await lead.close();
        approvals.close();
      },
    };
  }
  const nothingKept = (kept: Map<string, unknown>) =>
    [...kept.keys()].every((k) => !/^(held|apply|applied)\|/.test(k));

  test("not answered: the ask closes, the call is never run, and the lead is told both", async () => {
    const r = await team();
    expect((await r.ask())?.decision.state).toBe("open");
    expect(await r.cancel()).toBe("cancelled");
    await until(async () => (await r.about()).length === 1, "told");
    const [note] = await r.about();
    expect(note?.text).toContain("save");
    expect(note?.text).toContain("was not run");
    const asked = await r.ask();
    expect(asked?.ask.done).toBe("closed");
    expect(note?.data).toMatchObject({
      withdrawn: asked?.ask.id,
      tool: "save",
    });
    await until(() => nothingKept(r.kept), "dropped");
    // The note came last; the lead wakes for the stop all the same.
    await until(() => r.leadTurns().length === 1, "the lead is woken");

    // A late answer runs nothing, nor does the task reopened.
    await reply(r.inbox, "allow", "q", asked?.seq);
    await r.plugin.crew().send(r.t.id, "do it otherwise");
    await until(() => (r.worker()?.sent().length ?? 0) === 1, "reopened");
    expect(r.worker()?.sent()[0]).toContain("do it otherwise");
    await sleep(60);
    expect(r.w.ran).toEqual([]);
    expect(await r.about()).toHaveLength(1);
    await r.stop();
  });

  test("allowed, and being run: it may have taken effect, and that is told", async () => {
    const w = work();
    let release = () => {};
    w.set({
      gate: new Promise<void>((x) => {
        release = x;
      }),
    });
    const r = await team(w);
    await reply(r.inbox, "allow");
    await until(() => w.ran.length === 1, "it runs");
    expect(await r.cancel()).toBe("cancelled");
    await until(async () => (await r.about()).length === 1, "told");
    expect((await r.about())[0]?.text).toContain("may have taken effect");
    await until(() => nothingKept(r.kept), "dropped");
    release();
    await r.plugin.crew().send(r.t.id, "again");
    await sleep(60);
    expect(w.ran).toHaveLength(1);
    expect(await r.about()).toHaveLength(1);
    await r.stop();
  });

  test("stopped by a refusal of another call: this one ends too; the refused one is not told twice", async () => {
    const r = await team();
    await r.worker()?.call("save", { text: "y" });
    await reply(r.inbox, "stop");
    await until(async () => (await r.about()).length === 1, "told");
    expect((await r.about())[0]?.data?.withdrawn).toBe((await r.ask())?.ask.id);
    await sleep(30);
    expect(await r.about()).toHaveLength(1);
    expect(await open(r.inbox)).toEqual([]);
    expect(r.w.ran).toEqual([]);
    await r.stop();
  });

  test("stopped while no approver ran: the next one closes the ask and says so", async () => {
    const r = await team();
    r.approvals.close();
    expect(await r.cancel()).toBe("cancelled");
    await sleep(30);
    expect(await r.about()).toEqual([]);
    const next = inboxApprove({ inbox: r.inbox, store: r.kv });
    await next.ready;
    expect(await r.about()).toHaveLength(1);
    expect((await r.ask())?.ask.done).toBe("closed");
    expect(nothingKept(r.kept)).toBe(true);
    next.close();
    await r.stop();
  });

  test("a close is no cancel: the call stays, and is run once its worker is back", async () => {
    const r = await team();
    await r.plugin.crew().close();
    await sleep(30);
    expect((await r.ask())?.decision.state).toBe("open");
    expect(await r.about()).toEqual([]);
    await r.plugin.crew().start();
    await reply(r.inbox, "allow");
    await until(() => r.w.ran.length === 1, "run");
    await r.stop();
  });
});

describe("calls that widen what the agent may do", () => {
  const mode = () => {
    const seen: string[] = [];
    let budget = 10;
    return {
      seen,
      tools: [
        defineTool({
          name: "mode",
          description: "Pause or resume.",
          input: s.object({ to: s.enum(["paused", "running"]) }),
          effect: "write",
          // Resumed again is not the same resuming.
          callKey: false,
          leeway: (i: { to: string }) =>
            i.to === "running" ? "widens" : "narrows",
          run: ({ to }) => {
            seen.push(to);
            return ok({ to }, to);
          },
        }),
        defineTool({
          name: "budget",
          description: "Set the budget.",
          input: s.object({ n: s.integer() }),
          effect: "write",
          leeway: async (i: { n: number }) =>
            i.n > budget ? "widens" : "narrows",
          run: ({ n }) => {
            budget = n;
            return ok({ n }, `budget ${n}`);
          },
        }),
      ] as Tool<TurnScope>[],
    };
  };

  test("held each time with nothing configured; no lasting grant answers it; narrowing passes", async () => {
    const m = mode();
    const r = setup({ tools: m.tools, policies: [] });
    const p = await r.start();
    await p.turn();
    expect((await p.agent.call("mode", { to: "paused" })).text).toBe("paused");
    expect((await p.agent.call("budget", { n: 5 })).text).toBe("budget 5");
    expect((await p.agent.call("budget", { n: 6 })).result).toMatchObject({
      error: { code: "held" },
    });
    // A grant on record does not answer it.
    await r.kv.put("always|a|tool:mode", true);
    for (let i = 0; i < 2; i++) {
      expect(
        (await p.agent.call("mode", { to: "running" })).result,
      ).toMatchObject({ error: { code: "held" } });
      const [ask] = (await open(p.inbox)).filter((a) => a.ask.tool === "mode");
      expect(ask?.ask.options.map((o) => o.id)).not.toContain("always");
      expect(ask?.ask.title).toContain("widens what the agent may do");
      await reply(p.inbox, "allow", "p", ask?.seq);
      expect((await p.agent.call("mode", { to: "running" })).text).toBe(
        "running",
      );
    }
    expect(m.seen).toEqual(["paused", "running", "running"]);
    await p.stop();
  });

  test("held by another policy too: a person is asked once, for the widening", async () => {
    const m = mode();
    const r = setup({
      tools: m.tools,
      policies: [holdWhen({ match: () => true, reason: "confirm" })],
    });
    const p = await r.start();
    await p.turn();
    await p.agent.call("mode", { to: "running" });
    const asks = await open(p.inbox);
    expect(asks).toHaveLength(1);
    expect(asks[0]?.ask.title).toContain("widens");
    await reply(p.inbox, "allow");
    expect((await p.agent.call("mode", { to: "running" })).text).toBe(
      "running",
    );
    expect(await open(p.inbox)).toHaveLength(0);
    await p.stop();
  });

  test("a lasting grant for one hold does not cover a further one that asks every time", async () => {
    const w = work();
    const r = setup({
      tools: [w.save],
      policies: [
        holdWhen({ match: () => true, reason: "confirm" }),
        holdWhen({ match: () => true, reason: "each", everyTime: true }),
      ],
    });
    await r.kv.put("always|a|tool:save", true);
    const p = await r.start();
    await p.turn();
    expect((await p.agent.call("save", { text: "x" })).result).toMatchObject({
      error: { code: "held" },
    });
    expect((await open(p.inbox))[0]?.ask.title).toContain("each");
    await reply(p.inbox, "allow");
    expect((await p.agent.call("save", { text: "x" })).text).toBe("saved x");
    await p.stop();
  });

  test("without an approve it stays held; `calls.widening` words it and has it run on the answer", async () => {
    const m = mode();
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(chat("a"));
    const approvals = inboxApprove({ inbox });
    for (const approve of [undefined, approvals.approve]) {
      const agent = await createAgent({
        id: "a",
        inbox,
        runtime: scriptedAdapter(),
        chat: "chat",
        tools: m.tools,
        calls: { widening: { reason: "more room", apply: "on_answer" } },
        ...(approve ? { approve } : {}),
        ...fast,
      });
      await agent.start();
      await inbox.append(
        "chat",
        { author: "p", body: { text: "go" }, mentions: ["a"] },
        { basis: null },
      );
      await until(() => agent.run.current()?.state === "active", "turn");
      const out = await agent.call("mode", { to: "running" });
      expect(out.result).toMatchObject({ error: { code: "held" } });
      expect(out.text).toContain("more room");
      expect(m.seen).toEqual([]);
      if (approve) {
        await reply(inbox, "allow");
        await until(() => m.seen.length === 1, "run on the answer");
      }
      await agent.close();
    }
    approvals.close();
  });

  test("the kit's own: cancelling a reminder narrows, setting one is neither", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    const agent = await createAgent({
      id: "a",
      inbox,
      runtime: scriptedAdapter(),
      plugins: [reminders()],
    });
    const of = (n: string) =>
      agent.tools().find((t) => t.tool.name === n)?.tool.leeway;
    expect(of("reminder_cancel")).toBe("narrows");
    expect(of("remind")).toBeUndefined();
    await agent.close();
  });
});
