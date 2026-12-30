import { describe, expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore,
  type Inbox,
  type InboxStore,
} from "@rien7/agent-inbox";
import { defineTool, holdWhen, ok, s } from "@rien7/agent-tools";
import {
  type ApprovalRequest,
  answerAsk,
  asksIn,
  inboxApprove,
  type KeyValue,
  memoryKv,
  type RunSpec,
  type TurnScope,
} from "../src/index.ts";
import { pause, say, texts, until, world } from "./runs-world.ts";

const OWN = "run:a/x";

/** Several runs with a tool that is asked about; people are asked in `main`. */
async function asked(
  o: {
    kv?: KeyValue;
    store?: InboxStore;
    state?: KeyValue;
    apply?: boolean;
    asks?: (run: string) => RunSpec["asks"];
    spec?: (run: string) => RunSpec | null;
    idleMs?: number;
    /** What a call waits for once it runs. */
    during?: () => Promise<void>;
    /** Without `Approve.withdraw`. */
    bare?: boolean;
  } = {},
) {
  const inbox = createInbox({ store: o.store ?? createMemoryStore() });
  const kv = o.kv ?? memoryKv();
  const approvals = inboxApprove({ inbox, store: kv });
  const { withdraw: _, ...said } = { ...approvals.approve };
  const ran: { text: string; run: string | undefined; turn: string }[] = [];
  const save = defineTool({
    name: "save",
    description: "Save a note.",
    input: s.object({ text: s.string() }),
    effect: "write",
    run: async ({ text }, c: { scope: TurnScope }) => {
      ran.push({ text, run: c.scope.run, turn: c.scope.turn });
      await o.during?.();
      return ok({ text }, `saved ${text}`);
    },
  });
  const w = await world({
    inbox,
    approve: o.bare
      ? Object.assign((r: ApprovalRequest) => approvals.approve(r), said)
      : approvals.approve,
    ...(o.state ? { store: o.state } : {}),
    ...(o.idleMs === undefined ? {} : { idleMs: o.idleMs }),
    tools: [save],
    toolPolicies: [
      holdWhen<TurnScope>({
        match: (t) => t.name === "save",
        reason: "writes are confirmed",
        ...(o.apply ? { apply: "on_answer" as const } : {}),
      }),
    ],
    spec:
      o.spec ??
      ((run) => {
        const asks = o.asks ? o.asks(run) : { where: "main" };
        return { plugins: ["host"], ...(asks ? { asks } : {}) };
      }),
  });
  await w.agent.start();
  return {
    ...w,
    approvals,
    kv,
    ran,
    asks: (stream = "main") => asksIn(inbox, stream),
    async turn(run: string) {
      await say(inbox, `${run}/1`, "go");
      await until(() => w.running(run), `a turn of ${run}`);
    },
    async stop() {
      await w.agent.close();
      approvals.close();
    },
  };
}
const question = {
  id: "q",
  question: "which?",
  multiSelect: false,
  allowOther: true,
  secret: false,
};
const answer = async (inbox: Inbox, choice: string, stream = "main") => {
  const open = (await asksIn(inbox, stream)).filter(
    (a) => a.decision.state === "open",
  );
  const [a] = open;
  if (!a || open.length > 1) throw new Error(`${open.length} open asks`);
  await answerAsk(inbox, stream, { ask: a.ask, seq: a.seq, by: "p", choice });
};

describe("approvals of a run", () => {
  test("asked where the host says, told in the run's own stream; the run whose stream it was asked in is not woken", async () => {
    const w = await asked();
    await w.turn("x");
    expect((await w.at("x").call("save", { text: "n" })).text).toContain(
      "A person was asked",
    );
    // Nothing of it where the people are who should not decide.
    expect(await texts(w.inbox, "x/1")).toEqual(["go"]);
    const [ask] = await w.asks();
    expect(ask?.ask.title).toContain("save");
    expect(ask?.ask.home).toEqual({ stream: OWN, about: "x/1" });
    const own = await w.inbox.stream(OWN);
    expect(own?.members.map((m) => m.kind).sort()).toEqual(["agent", "system"]);
    expect(own?.bindings).toEqual([]);
    await w.at("x").call("message_post", { text: "asked" });
    await w.end("x");
    const turns = w.at("x").sent().length;
    await answer(w.inbox, "allow");
    await until(() => w.running("x"), "x woken by the answer");
    expect(w.at("x").sent().length).toBe(turns + 1);
    const told = w.at("x").sent().at(-1);
    expect(told).toContain("was allowed: call it again");
    expect(told).toContain("inbox:stream/x/1");
    expect((await w.at("x").call("save", { text: "n" })).text).toBe("saved n");
    expect(w.ran.map((r) => r.run)).toEqual(["x"]);
    expect(w.at(null).sent()).toEqual([]);
    // Told there, it is told: nobody is there to be answered.
    await w.end("x");
    await until(
      async () =>
        !(await w.inbox.list("a")).some((i) => i.stream === OWN && i.unread),
      "own stream read",
    );
    expect(w.at("x").sent().length).toBe(turns + 1);
    await w.stop();
  });

  test("a run with nowhere to ask is refused at once, whatever asks", async () => {
    const w = await asked({ asks: () => undefined });
    await w.turn("x");
    const x = w.at("x");
    expect((await x.call("save", { text: "n" })).result).toMatchObject({
      ok: false,
      error: { code: "denied" },
    });
    x.requests.set("q1", {
      kind: "question",
      questions: [question],
    });
    x.driver.emit({ kind: "approval", requestId: "r1", type: "exec" });
    x.driver.emit({ kind: "approval", requestId: "q1", type: "ask" });
    await until(() => x.answers.length + x.replies.length === 2, "refusals");
    expect(x.answers).toEqual([{ requestId: "r1", decision: "deny" }]);
    expect(x.replies).toEqual([
      { requestId: "q1", answer: { declined: true } },
    ]);
    for (const at of ["main", "x/1"]) expect(await w.asks(at)).toEqual([]);
    expect(await w.inbox.stream(OWN)).toBeNull();
    expect(w.ran).toEqual([]);
    await w.stop();
  });

  test("the runtime's own requests and questions go there too, and the answer to the run that waits", async () => {
    const w = await asked();
    await w.turn("x");
    const x = w.at("x");
    x.driver.emit({ kind: "approval", requestId: "r1", type: "exec" });
    await until(async () => (await w.asks()).length === 1, "ask");
    await answer(w.inbox, "allow");
    await until(() => x.answers.length === 1, "answer");
    expect(x.answers[0]).toEqual({ requestId: "r1", decision: "allow" });
    x.requests.set("q1", {
      kind: "question",
      questions: [{ ...question, options: [{ label: "this" }] }],
    });
    x.driver.emit({ kind: "approval", requestId: "q1", type: "ask" });
    await until(async () => (await w.asks()).length === 2, "question");
    await answer(w.inbox, "1");
    await until(() => x.replies.length === 1, "reply");
    expect(x.replies[0]?.answer).toMatchObject({
      answers: { q: { selected: ["this"] } },
    });
    expect(await w.asks("x/1")).toEqual([]);
    await w.stop();
  });

  test("an `always` is that run's: not another's, nor the main one's; `principal` shares it", async () => {
    const w = await asked({
      asks: (run) => ({
        where: "main",
        ...(run === "x" ? {} : { principal: "others" }),
      }),
    });
    await w.turn("x");
    await w.at("x").call("save", { text: "n" });
    await answer(w.inbox, "always");
    await until(
      async () => (await w.approvals.grants()).length === 1,
      "the grant",
    );
    expect((await w.approvals.grants())[0]).toMatchObject({
      principal: "a/run/x",
      what: "tool:save",
    });
    expect((await w.at("x").call("save", { text: "m" })).text).toBe("saved m");
    await w.turn("y");
    // The very same call by another run is another ask.
    expect((await w.at("y").call("save", { text: "n" })).text).toContain(
      "A person was asked",
    );
    await answer(w.inbox, "always");
    await until(
      async () => (await w.approvals.grants("others")).length === 1,
      "y's",
    );
    await say(w.inbox, "main", "go");
    await until(() => w.running(null), "main");
    expect((await w.at(null).call("save", { text: "k" })).text).toContain(
      "A person was asked",
    );
    await w.stop();
  });

  test("the same call by two runs is two asks, and an answer to one is not the other's", async () => {
    // One principal for both, so only the run tells them apart.
    const w = await asked({
      asks: () => ({ where: "main", principal: "both" }),
    });
    await w.turn("x");
    await w.turn("y");
    await w.at("x").call("save", { text: "n" });
    await answer(w.inbox, "allow");
    await w.at("y").call("save", { text: "n" });
    expect(await w.asks()).toHaveLength(2);
    expect(w.ran).toEqual([]);
    expect((await w.at("x").call("save", { text: "n" })).text).toBe("saved n");
    expect(w.ran.map((r) => r.run)).toEqual(["x"]);
    await w.stop();
  });

  test("run on the answer in the run it was made in, opened again for it", async () => {
    const w = await asked({ apply: true, idleMs: 20 });
    await w.turn("x");
    const turn = w.agent
      .runs()
      .find((r) => r.id === "x")
      ?.run.current()?.id;
    await w.at("x").call("save", { text: "n" });
    await w.at("x").call("message_post", { text: "asked" });
    await w.end("x");
    await until(() => w.life().includes("x:closed"), "x closed");
    await answer(w.inbox, "allow");
    await until(() => w.ran.length === 1, "the call");
    expect(w.ran).toEqual([{ text: "n", run: "x", turn: turn as string }]);
    await until(() => w.running("x"), "x told");
    expect(w.at("x").sent().at(-1)).toContain("saved n");
    expect(w.at(null).sent()).toEqual([]);
    await w.stop();
  });

  test("allowed while no process ran: run in its run at the next start", async () => {
    const store = createMemoryStore();
    const kv = memoryKv();
    const state = memoryKv();
    const one = await asked({ apply: true, store, kv, state });
    await one.turn("x");
    await one.at("x").call("save", { text: "n" });
    await one.at("x").call("message_post", { text: "asked" });
    await one.end("x");
    await one.stop();
    await answer(createInbox({ store }), "allow");
    const two = await asked({ apply: true, store, kv, state });
    await until(() => two.ran.length === 1, "the call");
    expect(two.ran[0]?.run).toBe("x");
    await two.stop();
  });

  test("the run is not there any more: the call is not run, and the ask says so", async () => {
    let there = true;
    const w = await asked({
      apply: true,
      spec: (run) =>
        there || run !== "x"
          ? { plugins: ["host"], asks: { where: "main" } }
          : null,
    });
    await w.turn("x");
    await w.at("x").call("save", { text: "n" });
    await w.at("x").call("message_post", { text: "asked" });
    await w.end("x");
    there = false;
    await w.agent.runsChanged();
    await answer(w.inbox, "allow");
    await until(
      async () =>
        (await texts(w.inbox, "main")).some((t) =>
          t.includes("is not there any more"),
        ),
      "the ask says so",
    );
    expect(w.ran).toEqual([]);
    expect([...(w.kv as ReturnType<typeof memoryKv>).data.keys()]).toEqual([]);
    await w.stop();
  });

  test("a call being run on its answer is not cut off when what its run may have changes", async () => {
    let release: () => void = () => undefined;
    let has: (run: string) => RunSpec = () => ({
      plugins: ["host"],
      asks: { where: "main" },
    });
    const w = await asked({
      apply: true,
      spec: (run) => has(run),
      during: () =>
        new Promise<void>((r) => {
          release = r;
        }),
    });
    await w.turn("x");
    await w.at("x").call("save", { text: "n" });
    await w.at("x").call("message_post", { text: "asked" });
    await w.end("x");
    await answer(w.inbox, "allow");
    await until(() => w.ran.length === 1, "the call");
    has = () => ({
      plugins: ["host"],
      asks: { where: "main" },
      instructions: "more",
    });
    await w.agent.runsChanged();
    await pause(30);
    expect(w.life()).not.toContain("x:closing");
    release();
    await until(
      async () => (await texts(w.inbox, OWN)).some((t) => t.includes("saved")),
      "told",
    );
    // It is told in a turn, and closes after that.
    await until(() => w.running("x"), "x told");
    expect(w.life()).not.toContain("x:closing");
    await w.end("x");
    await until(() => w.life().includes("x:closed"), "closed after it");
    expect(w.ran).toHaveLength(1);
    await w.stop();
  });

  test("the run is forgotten: what it asked is closed, and an answer runs nothing", async () => {
    for (const apply of [true, false]) {
      const w = await asked({ apply });
      await w.turn("x");
      await w.turn("y");
      await w.at("x").call("save", { text: "n" });
      await w.at("y").call("save", { text: "y's" });
      await w.agent.forgetRun("x");
      const [of, other] = await w.asks();
      expect(of?.ask.done).toBe("closed");
      expect(other?.decision.state).toBe("open");
      if (!of) throw new Error("no ask");
      await answerAsk(w.inbox, "main", {
        ask: of.ask,
        seq: of.seq,
        by: "p",
        choice: "allow",
      }).catch(() => undefined);
      await say(w.inbox, "main", "allow");
      await pause(40);
      expect(w.ran).toEqual([]);
      expect(await w.inbox.stream(OWN)).toBeNull();
      expect(w.life().filter((l) => l === "x:open")).toHaveLength(1);
      // The other's stands, and is what is kept.
      const kept = [...(w.kv as ReturnType<typeof memoryKv>).data.keys()];
      expect(
        kept.filter((k) => k.startsWith(apply ? "apply|" : "held|")),
      ).toHaveLength(1);
      await w.stop();
    }
  });

  test("the run is forgotten with an approve that cannot take back what was asked: the call is not run", async () => {
    const w = await asked({ apply: true, bare: true });
    await w.turn("x");
    await w.at("x").call("save", { text: "n" });
    await w.agent.forgetRun("x");
    await answer(w.inbox, "allow");
    await until(
      async () =>
        (await texts(w.inbox, "main")).some((t) =>
          t.includes("is not there any more"),
        ),
      "the ask says so",
    );
    expect(w.ran).toEqual([]);
    expect(w.life().filter((l) => l === "x:open")).toHaveLength(1);
    await w.stop();
  });

  test("deny and stop ends the turn of the run that asked, and no other", async () => {
    const w = await asked();
    await w.turn("x");
    await w.turn("y");
    await say(w.inbox, "main", "go");
    await until(() => w.running(null), "main");
    await w.at("x").call("save", { text: "n" });
    await answer(w.inbox, "stop");
    await until(() => w.at("x").driver.aborts > 0, "x stopped");
    expect(w.at("y").driver.aborts).toBe(0);
    expect(w.at(null).driver.aborts).toBe(0);
    await w.stop();
  });
});
