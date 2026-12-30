import { describe, expect, test } from "bun:test";
import { createInbox, createMemoryStore, type Inbox } from "@rien7/agent-inbox";
import {
  defineTool,
  holdWhen,
  ok,
  s,
  type ToolPolicy,
} from "@rien7/agent-tools";
import {
  type ApprovalRequest,
  type ApprovalText,
  type Approve,
  answerAsk,
  asksIn,
  createAgent,
  type HeldCall,
  type InboxApproveOptions,
  inboxApprove,
  memoryKv,
  routeApprove,
  type TurnScope,
  wrapApprove,
} from "../src/index.ts";
import { scriptedAdapter } from "../src/testing.ts";

const until = async (
  cond: () => boolean | Promise<boolean>,
  what: string,
  ms = 2_000,
) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 2));
  }
};

/** A tool that records its runs; `gate` holds one open. */
function work(name = "save") {
  const ran: string[] = [];
  const o: { gate?: Promise<void> } = {};
  const tool = defineTool({
    name,
    description: "Save a note.",
    input: s.object({ text: s.string() }),
    effect: "write",
    run: async ({ text }) => {
      ran.push(text);
      await o.gate;
      return ok({ text }, `saved ${text}`);
    },
  });
  return { ran, tool, o };
}

/** An inbox whose clock and the approver's are one, and moves at each reading: no two moments are the same. */
async function rig(options: Partial<InboxApproveOptions> = {}) {
  let t = 0;
  const now = () => {
    t = Math.max(t + 1, Date.now());
    return t;
  };
  const inbox = createInbox({
    store: createMemoryStore(),
    now: () => new Date(now()).toISOString(),
  });
  await inbox.saveStream({
    id: "chat",
    kind: "chat",
    members: [
      { id: "p", kind: "person" },
      { id: "a", kind: "agent" },
      { id: "b", kind: "agent" },
    ],
    bindings: [],
  });
  const kv = memoryKv();
  const approver = () => inboxApprove({ inbox, store: kv, now, ...options });
  return { inbox, kv, now, approver, approvals: approver() };
}

const { tool: saveTool } = work();
let calls = 0;
const hold = (
  text: string,
  more: {
    agent?: string;
    principal?: string;
    everyTime?: true;
    onlyFor?: { id: string; name?: string };
    further?: true;
    apply?: HeldCall;
  } = {},
): ApprovalRequest => ({
  kind: "tool",
  agent: "a",
  turn: { agent: "a", conversation: "agent:a", turn: "t", stream: "chat" },
  tool: saveTool as never,
  call: { id: `c${++calls}`, tool: "save", input: { text } },
  reason: "writes are confirmed",
  signal: new AbortController().signal,
  ...more,
});
const HELD = { pending: expect.any(String) };

const lastAsk = async (inbox: Inbox) => {
  const a = (await asksIn(inbox, "chat")).at(-1);
  if (!a) throw new Error("no ask");
  return a;
};
/** Answer an ask (the last one) and wait until that was acted on. */
async function answer(
  inbox: Inbox,
  choice: string,
  o: { by?: string; seq?: number } = {},
) {
  const seq = o.seq ?? (await lastAsk(inbox)).seq;
  const find = async () =>
    (await asksIn(inbox, "chat")).find((x) => x.seq === seq);
  const a = await find();
  if (!a) throw new Error("no ask");
  await answerAsk(inbox, "chat", {
    ask: a.ask,
    seq,
    by: o.by ?? "p",
    choice,
  });
  if ((o.by ?? "p") === "p")
    await until(async () => (await find())?.ask.done === "answered", "shown");
  return a;
}

describe("lasting grants on record", () => {
  test("a person's lasting answer is listed as it is answered, with its facts, and allows from then on", async () => {
    const r = await rig();
    expect(await r.approvals.grants()).toEqual([]);
    expect(await r.approvals.approve(hold("x"))).toMatchObject(HELD);
    expect(await r.approvals.grants()).toEqual([]);
    const a = await answer(r.inbox, "always");
    const d = (await asksIn(r.inbox, "chat"))[0]?.decision;
    if (d?.state !== "answered") throw new Error("not answered");
    const grant = {
      principal: "a",
      what: "tool:save",
      by: "p",
      at: Date.parse(d.at),
      ask: { id: a.ask.id, stream: "chat", seq: a.seq },
    };
    // Before the agent calls again.
    expect(await r.approvals.grants()).toEqual([grant]);
    expect(await r.approvals.approve(hold("x"))).toBe("allow");
    expect(await r.approvals.approve(hold("y"))).toBe("allow");
    expect(await r.approvals.grants()).toEqual([grant]);
    r.approvals.close();
  });

  test("allowed once, refused, or 'always' from an agent the host lets answer: none", async () => {
    const r = await rig({ who: () => ["p", "b"] });
    for (const choice of ["allow", "deny"]) {
      await r.approvals.approve(hold(choice));
      await answer(r.inbox, choice);
      await r.approvals.approve(hold(choice));
    }
    await r.approvals.approve(hold("x"));
    await answer(r.inbox, "always", { by: "b" });
    expect(await r.approvals.approve(hold("x"))).toBe("allow");
    expect(await r.approvals.approve(hold("x"))).toMatchObject(HELD);
    expect(await r.approvals.grants()).toEqual([]);
    r.approvals.close();
  });

  test("a runtime's own requests are granted, listed and taken back too", async () => {
    const r = await rig();
    const answers: unknown[] = [];
    const ask = () =>
      r.approvals.approve({
        kind: "runtime",
        agent: "a",
        turn: {
          agent: "a",
          conversation: "agent:a",
          turn: "t",
          stream: "chat",
        },
        requestId: "q",
        type: "permission",
        ask: { kind: "approval", tool: "Bash" },
        signal: new AbortController().signal,
        answer: async (d) => void answers.push(d),
      });
    expect(await ask()).toBe("pending");
    const a = await answer(r.inbox, "always");
    await until(() => answers.length === 1, "answered");
    expect(await r.approvals.grants()).toMatchObject([
      { what: "runtime:Bash", by: "p", ask: { id: a.ask.id, seq: a.seq } },
    ]);
    expect(await ask()).toBe("allow");
    expect(await r.approvals.revoke("a", "runtime:Bash", { by: "p" })).toBe(
      true,
    );
    expect(await ask()).toBe("pending");
    r.approvals.close();
  });

  test("they outlive the approver, and are listed by principal", async () => {
    const r = await rig();
    await r.approvals.approve(hold("x"));
    await answer(r.inbox, "always");
    await r.approvals.approve(hold("x", { principal: "a/crew/w" }));
    await answer(r.inbox, "always");
    r.approvals.close();
    const next = r.approver();
    const of = async (p?: string) =>
      (await next.grants(p)).map((g) => g.principal);
    expect(await of()).toEqual(["a", "a/crew/w"]);
    expect(await of("a")).toEqual(["a"]);
    expect(await of("a/crew/w")).toEqual(["a/crew/w"]);
    expect(await of("b")).toEqual([]);
    expect(await next.approve(hold("y"))).toBe("allow");
    // Taken back for one, it stands for the other; and that outlives it too.
    expect(await next.revoke("a", "tool:save", { by: "p" })).toBe(true);
    next.close();
    const last = r.approver();
    expect((await last.grants()).map((g) => g.principal)).toEqual(["a/crew/w"]);
    expect(await last.approve(hold("y"))).toMatchObject(HELD);
    last.close();
  });

  test("one stored before there were records allows, is listed, and can be taken back", async () => {
    const r = await rig();
    await r.kv.put("always|a|tool:save", true);
    // A slash was no trouble in those keys, though it is written otherwise now.
    await r.kv.put("always|b/c|tool:save", true);
    expect(await r.approvals.grants()).toEqual([
      { principal: "a", what: "tool:save" },
      { principal: "b/c", what: "tool:save" },
    ]);
    expect(await r.approvals.approve(hold("x"))).toBe("allow");
    expect(await r.approvals.approve({ ...hold("x"), agent: "b/c" })).toBe(
      "allow",
    );
    for (const who of ["a", "b/c"]) {
      expect(await r.approvals.revoke(who, "tool:save", { by: "p" })).toBe(
        true,
      );
      expect(
        await r.approvals.approve({ ...hold("x"), agent: who }),
      ).toMatchObject(HELD);
    }
    expect(await r.approvals.grants()).toEqual([]);
    r.approvals.close();
  });

  test("0.8.2 kept names as they are, and a list: a grant that says whose it is stands under its old key, one that was taken back stays so", async () => {
    const r = await rig();
    const what = "tool:save";
    const old = (principal: string) => ({ principal, what, by: "p", at: 1 });
    await r.kv.put("always|a|b|tool:save", old("a|b"));
    await r.kv.put("always|c|tool:save", null);
    // From before: whose this is, the key does not say.
    await r.kv.put("always|d|e|tool:save", true);
    await r.kv.put("grants|", [{ principal: "a|b", what }]);
    await r.kv.put("offer|gone|3", { principal: "a", what });
    r.approvals.close();
    const next = r.approver();
    await next.ready;
    const as = (agent: string) => next.approve({ ...hold("x"), agent });
    expect(await next.grants()).toEqual([old("a|b")]);
    expect(await as("a|b")).toBe("allow");
    expect(await as("d|e")).toMatchObject(HELD);
    // What none needs any more is gone.
    for (const k of ["grants|", "always|c|tool:save", "offer|gone|3"])
      expect(r.kv.data.has(k)).toBe(false);
    expect(await next.revoke("a|b", what, { by: "p" })).toBe(true);
    expect(await as("a|b")).toMatchObject(HELD);
    expect(await next.grants()).toEqual([]);
    next.close();

    // An "always" answered before 0.8.2 took it back does not grant it again.
    const q = await rig();
    await q.approvals.approve({ ...hold("y"), agent: "a", principal: "a/b" });
    await q.kv.put("revoked|a/b|tool:save", { by: "p", at: Date.now() + 9e6 });
    await answer(q.inbox, "always");
    expect(await q.approvals.grants()).toEqual([]);
    q.approvals.close();
  });

  test("two approvers on one store lose none of each other's grants", async () => {
    const r = await rig();
    const other = r.approver();
    const who = ["a", "b", "c", "d"];
    for (const [i, agent] of who.entries()) {
      await (i % 2 ? other : r.approvals).approve({ ...hold("x"), agent });
      await answer(r.inbox, "always");
    }
    const all = async (x: typeof other) =>
      (await x.grants()).map((g) => g.principal).sort();
    expect(await all(r.approvals)).toEqual(who);
    expect(await all(other)).toEqual(who);
    other.close();
    r.approvals.close();
  });
});

describe("a lasting grant taken back", () => {
  test("the next call is held again, also the very one that was asked about; who did is kept; a person may grant it again", async () => {
    const r = await rig();
    await r.approvals.approve(hold("x"));
    await answer(r.inbox, "always");
    expect(await r.approvals.revoke("a", "tool:save", { by: "q" })).toBe(true);
    expect([...r.kv.data.keys()]).not.toContain("always|a|tool:save");
    expect(await r.kv.get("revoked|a|tool:save")).toEqual({
      by: "q",
      at: expect.any(Number),
    });
    expect(await r.approvals.grants()).toEqual([]);
    expect(await r.approvals.approve(hold("x"))).toMatchObject(HELD);
    expect(await r.approvals.approve(hold("y"))).toMatchObject(HELD);
    await answer(r.inbox, "always");
    expect(await r.approvals.grants()).toHaveLength(1);
    expect(await r.approvals.approve(hold("z"))).toBe("allow");
    r.approvals.close();
  });

  test("one that is not there: false, and nothing is kept", async () => {
    const r = await rig();
    expect(await r.approvals.revoke("a", "tool:none", { by: "p" })).toBe(false);
    expect([...r.kv.data.keys()]).toEqual([]);
    r.approvals.close();
  });

  test("an 'always' given before it on another call grants nothing after it; an 'allow' of one call stands", async () => {
    const r = await rig();
    const seqs: number[] = [];
    for (const text of ["x", "y", "z"]) {
      await r.approvals.approve(hold(text));
      seqs.push((await lastAsk(r.inbox)).seq);
    }
    await answer(r.inbox, "always", { seq: seqs[0] as number });
    await answer(r.inbox, "always", { seq: seqs[1] as number });
    await answer(r.inbox, "allow", { seq: seqs[2] as number });
    await r.approvals.revoke("a", "tool:save", { by: "p" });
    expect(await r.approvals.approve(hold("y"))).toMatchObject(HELD);
    expect(await r.approvals.grants()).toEqual([]);
    expect(await r.approvals.approve(hold("z"))).toBe("allow");
    expect(await r.approvals.approve(hold("z"))).toMatchObject(HELD);
    r.approvals.close();
  });

  test("the answer that gave it does not give it again, though the approver's clock is behind", async () => {
    const r = await rig({ now: () => Date.now() - 60_000 });
    await r.approvals.approve(hold("x"));
    await answer(r.inbox, "always");
    await r.approvals.revoke("a", "tool:save", { by: "p" });
    expect(await r.approvals.approve(hold("x"))).toMatchObject(HELD);
    expect(await r.approvals.grants()).toEqual([]);
    r.approvals.close();
  });
});

describe("lasting grants and an agent's calls", () => {
  async function agentOn(
    r: Awaited<ReturnType<typeof rig>>,
    w: ReturnType<typeof work>,
    policies: ToolPolicy<TurnScope>[],
    approvals = r.approvals,
  ) {
    const agent = await createAgent({
      id: "a",
      inbox: r.inbox,
      runtime: scriptedAdapter(),
      chat: "chat",
      tools: [w.tool],
      calls: { policies },
      approve: approvals.approve,
      wake: { quietMs: 5, maxWaitMs: 20 },
      run: { noticeMs: 5, tickMs: 0 },
    });
    await agent.start();
    return {
      agent,
      async turn() {
        await r.inbox.append(
          "chat",
          { author: "p", body: { text: "go" }, mentions: ["a"] },
          { basis: null },
        );
        await until(() => agent.run.current()?.state === "active", "turn");
      },
    };
  }
  const confirm = (more: object = {}) =>
    holdWhen<TurnScope>({
      match: (t) => t.name === "save",
      reason: "writes are confirmed",
      ...more,
    });
  const heldResult = { ok: false, error: { code: "held" } };

  test("a call it let through already runs to its end", async () => {
    const r = await rig();
    const w = work();
    await r.kv.put("always|a|tool:save", true);
    const { agent, turn } = await agentOn(r, w, [confirm()]);
    await turn();
    let go = () => {};
    w.o.gate = new Promise((done) => {
      go = done;
    });
    const running = agent.call("save", { text: "x" });
    await until(() => w.ran.length === 1, "it runs");
    expect(await r.approvals.revoke("a", "tool:save", { by: "p" })).toBe(true);
    expect((await agent.call("save", { text: "y" })).result).toMatchObject(
      heldResult,
    );
    go();
    expect((await running).text).toBe("saved x");
    expect(w.ran).toEqual(["x"]);
    await agent.close();
    r.approvals.close();
  });

  test("'always' covers the further holds of the call it answered, though it is a grant by then", async () => {
    const r = await rig();
    const w = work();
    const { agent, turn } = await agentOn(r, w, [
      confirm(),
      confirm({ reason: "each", everyTime: true }),
    ]);
    await turn();
    await agent.call("save", { text: "x" });
    await answer(r.inbox, "always");
    expect(await r.approvals.grants()).toHaveLength(1);
    expect((await agent.call("save", { text: "x" })).text).toBe("saved x");
    expect((await agent.call("save", { text: "y" })).result).toMatchObject(
      heldResult,
    );
    await agent.close();
    r.approvals.close();
  });

  test("a call to be run on its 'always', taken back before it ran, is not run; the agent is told", async () => {
    const r = await rig();
    const w = work();
    const policies = [confirm({ apply: "on_answer" })];
    const one = await agentOn(r, w, policies);
    await one.turn();
    await one.agent.call("save", { text: "x" });
    const { seq } = await lastAsk(r.inbox);
    await one.agent.close();
    // Answered while the agent is away: granted at once, run once it is back.
    await answer(r.inbox, "always");
    expect(await r.approvals.grants()).toHaveLength(1);
    await r.approvals.revoke("a", "tool:save", { by: "p" });
    const two = await agentOn(r, w, policies);
    const told = async () =>
      (await r.inbox.history("chat", { after: 0, limit: 100 })).filter(
        (e) => e.data?.expired !== undefined,
      );
    await until(async () => (await told()).length === 1, "told");
    const ask = (await asksIn(r.inbox, "chat")).find((a) => a.seq === seq);
    expect(ask?.ask.done).toBe("closed");
    expect(w.ran).toEqual([]);
    expect(await r.approvals.grants()).toEqual([]);
    await two.agent.close();
    r.approvals.close();
  });
});

describe("a lasting grant for one thing alone", () => {
  test("an approve that keeps them apart says so, through a route too", async () => {
    const r = await rig();
    const route = (a: Approve) => routeApprove(a, (q) => q);
    expect(r.approvals.approve.knowsOnlyFor).toBe(true);
    expect(route(r.approvals.approve).knowsOnlyFor).toBe(true);
    expect(route(async () => "allow").knowsOnlyFor).toBeUndefined();
  });

  test("a wrapped approve is what it was, with what is added later; what it does not answer goes on", async () => {
    const r = await rig();
    const inner = Object.assign(r.approvals.approve, { later: "kept" });
    const outer = wrapApprove(inner, async (q) =>
      q.kind === "tool" && q.tool.name === "free" ? "allow" : inner(q),
    );
    expect(outer).not.toBe(inner);
    expect(outer).toMatchObject({ knowsOnlyFor: true, later: "kept" });
    expect(outer.applies).toBe(inner.applies as never);
    expect(await outer(hold("x", one))).toMatchObject(HELD);
    const free = { ...hold("x"), tool: work("free").tool } as ApprovalRequest;
    expect(await outer(free)).toBe("allow");
  });

  const one = { onlyFor: { id: "m/1", name: "north" } };
  const two = { onlyFor: { id: "m/2" } };

  test("it says what it is for, is listed with it, and answers no other hold", async () => {
    const r = await rig();
    expect(await r.approvals.approve(hold("x", one))).toMatchObject(HELD);
    const { ask } = await answer(r.inbox, "always");
    expect(ask.options.map((o) => [o.id, o.label])).toEqual([
      ["allow", "Allow"],
      ["always", "Always allow for north"],
      ["deny", "Deny"],
    ]);
    expect(await r.approvals.grants()).toMatchObject([
      { principal: "a", what: "tool:save@m/1", onlyFor: "m/1", by: "p" },
    ]);
    // Any other input, whatever it is called by now; also after a restart.
    const again = r.approver();
    const renamed = { onlyFor: { id: "m/1", name: "south" } };
    expect(await again.approve(hold("y", renamed))).toBe("allow");
    // Not for another, nor the tool everywhere, nor somebody else.
    expect(await again.approve(hold("y", two))).toMatchObject(HELD);
    expect((await lastAsk(r.inbox)).ask.options[1]?.label).toBe(
      "Always allow for m/2",
    );
    expect(await again.approve(hold("z"))).toMatchObject(HELD);
    expect(
      await again.approve(hold("z", { ...one, principal: "w" })),
    ).toMatchObject(HELD);
  });

  test("one for the tool everywhere does not answer a hold that is limited", async () => {
    const r = await rig();
    await r.approvals.approve(hold("x"));
    await answer(r.inbox, "always");
    expect(await r.approvals.approve(hold("y"))).toBe("allow");
    expect(await r.approvals.approve(hold("y", one))).toMatchObject(HELD);
  });

  test("each is taken back by itself, by what it is listed as", async () => {
    const r = await rig();
    for (const more of [one, two, {}]) {
      await r.approvals.approve(hold("x", more));
      await answer(r.inbox, "always");
    }
    const all = await r.approvals.grants();
    expect(all.map((g) => g.what)).toEqual([
      "tool:save@m/1",
      "tool:save@m/2",
      "tool:save",
    ]);
    const { principal, what } = all[0] as (typeof all)[number];
    expect(await r.approvals.revoke(principal, what, { by: "p" })).toBe(true);
    expect((await r.approvals.grants()).map((g) => g.what)).toEqual([
      "tool:save@m/2",
      "tool:save",
    ]);
    expect(await r.approvals.approve(hold("n", one))).toMatchObject(HELD);
    expect(await r.approvals.approve(hold("n", two))).toBe("allow");
    expect(await r.approvals.approve(hold("n"))).toBe("allow");
  });

  test("an answer for one is none for the same call for another", async () => {
    const r = await rig();
    await r.approvals.approve(hold("x", one));
    await answer(r.inbox, "allow");
    expect(await r.approvals.approve(hold("x", two))).toMatchObject(HELD);
    expect(await r.approvals.approve(hold("x"))).toMatchObject(HELD);
    expect(await r.approvals.approve(hold("x", one))).toBe("allow");
    expect(await r.approvals.grants()).toEqual([]);
  });

  test("a call run on its answer grants the same; every time is every time", async () => {
    const r = await rig();
    const apply: HeldCall = {
      id: "h1",
      tool: "save",
      input: { text: "x" },
      turn: { agent: "a", conversation: "agent:a", turn: "t", stream: "chat" },
    };
    await r.approvals.approve(hold("x", { ...one, apply }));
    await answer(r.inbox, "always");
    expect((await r.approvals.grants()).map((g) => g.what)).toEqual([
      "tool:save@m/1",
    ]);
    expect(
      await r.approvals.approve(hold("y", { ...one, everyTime: true })),
    ).toMatchObject(HELD);
    expect((await lastAsk(r.inbox)).ask.options.map((o) => o.id)).not.toContain(
      "always",
    );
  });

  test("its name can be worded, and is never one that says another option", async () => {
    const labelIn = async (text: Partial<ApprovalText>) => {
      const r = await rig({ text });
      await r.approvals.approve(hold("x", one));
      return (await lastAsk(r.inbox)).ask.options[1]?.label;
    };
    const label = (alwaysFor: (name: string) => string) =>
      labelIn({ alwaysFor });
    expect(await label((n) => `For good, ${n}`)).toBe("For good, north");
    expect(await label(() => " deny ")).toBe("Always allow for m/1");
    expect(await label(() => "")).toBe("Always allow for m/1");
    // A host with words of its own does not get others among them.
    const options = { once: "Ja", always: "Immer", deny: "Nein", stop: "Halt" };
    expect(await labelIn({ options })).toBe("Immer · north");
    expect(await labelIn({ options, alwaysFor: () => "nein" })).toBe(
      "Immer · m/1",
    );
    expect(await labelIn({ options, alwaysFor: (n) => `Nur ${n}` })).toBe(
      "Nur north",
    );
    const r = await rig({
      text: { ask: () => ({ options: { always: "Yes, there" } }) },
    });
    await r.approvals.approve(hold("x", one));
    expect((await lastAsk(r.inbox)).ask.options[1]?.label).toBe("Yes, there");
  });
});
