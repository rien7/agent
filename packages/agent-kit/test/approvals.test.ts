import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore,
  type Inbox,
  type Stream,
} from "@rien7/agent-inbox";
import type { RunEvent } from "@rien7/agent-run";
import { defineTool, holdWhen, ok, s } from "@rien7/agent-tools";
import {
  type AgentPlugin,
  answerAsk,
  askActions,
  asksIn,
  createAgent,
  type InboxApproveOptions,
  inboxApprove,
  sqliteKv,
} from "../src/index.ts";
import { crew } from "../src/plugins/crew.ts";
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
/**
 * The run's events from now on. A stopped turn is followed at once by the
 * one the person's answer wakes, so "no turn" or "not active" may never be
 * there to poll; the events say what happened either way.
 */
const record = (run: { on(l: (e: RunEvent) => void): () => void }) => {
  const events: RunEvent[] = [];
  run.on((e) => events.push(e));
  return {
    ended: (id: string | undefined) => {
      for (const e of events)
        if (e.kind === "turn_ended" && e.end.turn.id === id) return e.end;
      return undefined;
    },
    startedAfter: (id: string | undefined) =>
      events.some((e) => e.kind === "turn_started" && e.turn.id !== id),
  };
};
const fast = {
  wake: { quietMs: 5, maxWaitMs: 20 },
  run: { noticeMs: 5, tickMs: 0 },
};
const chat = (agent: string): Stream => ({
  id: "chat",
  kind: "chat",
  members: [
    { id: "p", kind: "person" },
    { id: agent, kind: "agent" },
  ],
  bindings: [],
});
const save = defineTool({
  name: "save",
  description: "Save a note.",
  input: s.object({ text: s.string() }),
  effect: "write",
  run: ({ text }) => ok({ text }, `saved ${text}`),
});
const files: AgentPlugin = {
  name: "files",
  setup: () => ({ tools: [{ tools: [save], scope: () => ({}) }] }),
};
const confirmWrites = holdWhen({
  match: (t) => t.name === "save",
  reason: "writes are confirmed",
});
const openAsks = async (inbox: Inbox, stream = "chat") =>
  (await asksIn(inbox, stream)).filter((a) => a.decision.state === "open");

async function rig(
  o: {
    approve?: Partial<InboxApproveOptions>;
    policies?: (typeof confirmWrites)[];
  } = {},
) {
  const inbox = createInbox({
    store: createMemoryStore(),
    actions: askActions,
  });
  await inbox.saveStream(chat("a"));
  const approvals = inboxApprove({ inbox, ...o.approve });
  const runtime = scriptedAdapter();
  const agent = await createAgent({
    id: "a",
    inbox,
    runtime,
    chat: "chat",
    plugins: [files],
    calls: { policies: o.policies ?? [confirmWrites] },
    approve: approvals.approve,
    ...fast,
  });
  await agent.start();
  const c = () => runtime.conversations.get("agent:a");
  const turns = () => c()?.sent().length ?? 0;
  const end = async () => {
    c()?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => agent.run.current() === null, "idle");
  };
  await inbox.append(
    "chat",
    { author: "p", body: { text: "save it" } },
    { basis: null },
  );
  await until(() => agent.run.current()?.state === "active", "turn");
  return { inbox, approvals, agent, c, turns, end };
}

describe("inboxApprove: held tool calls", () => {
  test("held now; asked in the stream; the person's answer wakes the agent, whose retry goes through once", async () => {
    const r = await rig();
    expect((await r.agent.call("save", { text: "x" })).result).toMatchObject({
      ok: false,
      error: { code: "held" },
    });
    // Asking again before the answer: no second card.
    await r.agent.call("save", { text: "x" });
    const asks = await openAsks(r.inbox);
    expect(asks).toHaveLength(1);
    const ask = asks[0];
    expect(ask?.ask).toMatchObject({ kind: "tool", for: "a" });
    expect(ask?.ask.title).toContain("save");
    expect(ask?.ask.title).toContain("writes are confirmed");
    await r.agent.call("message_post", { text: "waiting for you" });
    await r.end();

    // Another agent cannot answer it.
    await answerAsk(r.inbox, "chat", {
      ask: ask?.ask as never,
      seq: ask?.seq as number,
      by: "a",
      choice: "allow",
    });
    await sleep(30);
    expect(await openAsks(r.inbox)).toHaveLength(1);

    await answerAsk(r.inbox, "chat", {
      ask: ask?.ask as never,
      seq: ask?.seq as number,
      by: "p",
      choice: "allow",
    });
    await until(() => r.turns() === 2, "woken by the answer");
    expect((await r.agent.call("save", { text: "x" })).text).toBe("saved x");
    // Once only: the next call is asked again.
    expect((await r.agent.call("save", { text: "x" })).result).toMatchObject({
      ok: false,
      error: { code: "held" },
    });
    await r.agent.close();
    r.approvals.close();
  });

  test("always grants the tool; a typed reply answers too", async () => {
    const r = await rig();
    await r.agent.call("save", { text: "1" });
    const [first] = await openAsks(r.inbox);
    // A plain message replying to the card, with an option's label.
    await r.inbox.append(
      "chat",
      {
        author: "p",
        body: { text: "always allow" },
        replyTo: first?.seq as number,
      },
      { basis: null },
    );
    await until(async () => (await openAsks(r.inbox)).length === 0, "answered");
    expect((await r.agent.call("save", { text: "1" })).text).toBe("saved 1");
    expect((await r.agent.call("save", { text: "2" })).text).toBe("saved 2");
    await r.agent.close();
    r.approvals.close();
  });

  test("the record decides: another approver over the same store reads the answer; a lost index asks again", async () => {
    const store = new Map<string, unknown>();
    const kv = {
      get: async (k: string) => store.get(k),
      put: async (k: string, v: unknown) => void store.set(k, v),
    };
    const r = await rig({ approve: { store: kv } });
    await r.agent.call("save", { text: "x" });
    const [a] = await openAsks(r.inbox);
    // The process that asked goes away before the answer.
    r.approvals.close();
    await answerAsk(r.inbox, "chat", {
      ask: a?.ask as never,
      seq: a?.seq as number,
      by: "p",
      choice: "allow",
    });
    const again = inboxApprove({ inbox: r.inbox, store: kv });
    const call = r.agent.tools().find((t) => t.tool.name === "save");
    expect(call).toBeDefined();
    const req = {
      kind: "tool" as const,
      agent: "a",
      turn: { agent: "a", conversation: "agent:a", turn: "t", stream: "chat" },
      tool: call?.tool as never,
      call: { id: "c", tool: "save", input: { text: "x" } },
      reason: "writes are confirmed",
      signal: new AbortController().signal,
    };
    expect(await again.approve(req)).toBe("allow");
    // Used once; with the index gone too, a new card.
    expect(await again.approve(req)).toMatchObject({
      pending: expect.any(String),
    });
    expect(await openAsks(r.inbox)).toHaveLength(1);
    store.clear();
    await again.approve(req);
    expect(await openAsks(r.inbox)).toHaveLength(2);
    again.close();
    await r.agent.close();
  });

  test("what a held call kept is deleted once it is settled: the table has no row of it left", async () => {
    const db = new Database(":memory:");
    const store = sqliteKv({ db });
    const rows = () =>
      (
        db.query("SELECT key FROM kit_kv ORDER BY key").all() as {
          key: string;
        }[]
      ).map((x) => x.key);
    const settle = async (inbox: Inbox, choice: string) => {
      const [a] = await openAsks(inbox);
      await answerAsk(inbox, "chat", {
        ask: a?.ask as never,
        seq: a?.seq as number,
        by: "p",
        choice,
      });
    };
    // Called again after the answer, allowed and refused.
    const r = await rig({ approve: { store } });
    for (const choice of ["allow", "deny"]) {
      await r.agent.call("save", { text: choice });
      // Its ask, and what "always" would grant.
      expect(rows()).toHaveLength(2);
      await settle(r.inbox, choice);
      await r.agent.call("save", { text: choice });
      await until(() => rows().length === 0, "nothing kept");
    }
    await r.agent.close();
    r.approvals.close();
    // Run on the answer: the call, the list of them, the offer and the receipt.
    const applied = await rig({
      approve: { store },
      policies: [
        holdWhen({
          match: (t) => t.name === "save",
          reason: "writes are confirmed",
          apply: "on_answer",
        }),
      ],
    });
    await applied.agent.call("save", { text: "x" });
    expect(rows()).toHaveLength(3);
    await settle(applied.inbox, "allow");
    await until(() => rows().length === 0, "nothing kept");
    // A row an earlier version emptied instead of deleting reads as absent.
    await applied.agent.call("save", { text: "y" });
    db.run("UPDATE kit_kv SET value = 'null'");
    expect(
      (await applied.agent.call("save", { text: "y" })).result,
    ).toMatchObject({ error: { code: "held" } });
    expect(await openAsks(applied.inbox)).toHaveLength(2);
    await applied.agent.close();
    applied.approvals.close();
  });

  test("everyTime: no lasting option, nothing granted; the model is told not to work around it", async () => {
    const r = await rig({
      policies: [
        holdWhen({
          match: (t) => t.name === "save",
          reason: "writes are confirmed",
          everyTime: true,
        }),
      ],
    });
    const first = await r.agent.call("save", { text: "x" });
    expect(first.result).toMatchObject({ error: { code: "held" } });
    expect(first.text).toContain("Do not call it again or work around it");
    const [a] = await openAsks(r.inbox);
    expect(a?.ask.options.map((o) => o.id)).toEqual(["allow", "deny", "stop"]);
    // Typing the lasting option's words is not an answer here.
    await r.inbox.append(
      "chat",
      { author: "p", body: { text: "always" }, replyTo: a?.seq as number },
      { basis: null },
    );
    await sleep(20);
    expect(await openAsks(r.inbox)).toHaveLength(1);
    await answerAsk(r.inbox, "chat", {
      ask: a?.ask as never,
      seq: a?.seq as number,
      by: "p",
      choice: "allow",
    });
    await until(async () => (await openAsks(r.inbox)).length === 0, "answered");
    expect((await r.agent.call("save", { text: "x" })).text).toBe("saved x");
    expect((await r.agent.call("save", { text: "y" })).result).toMatchObject({
      error: { code: "held" },
    });
    await r.agent.close();
    r.approvals.close();
  });

  test("waitMs: an answer inside the window lets the call through; the card shows the outcome, without buttons", async () => {
    const r = await rig({ approve: { waitMs: 500 } });
    const pending = r.agent.call("save", { text: "x" });
    await until(async () => (await openAsks(r.inbox)).length === 1, "asked");
    const [a] = await openAsks(r.inbox);
    await answerAsk(r.inbox, "chat", {
      ask: a?.ask as never,
      seq: a?.seq as number,
      by: "p",
      choice: "allow",
    });
    expect((await pending).text).toBe("saved x");
    await until(
      async () => (await asksIn(r.inbox, "chat"))[0]?.ask.done === "answered",
      "shown",
    );
    const [card] = await r.inbox.history("chat", { after: 1, limit: 1 });
    expect(card?.text).toContain("Allow · p");
    expect(
      askActions({
        body: { text: "", data: card?.data as never },
      } as never),
    ).toEqual([]);
    await r.agent.close();
    r.approvals.close();
  });

  test("deny refuses the retry", async () => {
    const r = await rig();
    await r.agent.call("save", { text: "x" });
    const [a] = await openAsks(r.inbox);
    await answerAsk(r.inbox, "chat", {
      ask: a?.ask as never,
      seq: a?.seq as number,
      by: "p",
      choice: "deny",
    });
    await until(async () => (await openAsks(r.inbox)).length === 0, "answered");
    expect((await r.agent.call("save", { text: "x" })).result).toMatchObject({
      ok: false,
      error: { code: "denied" },
    });
    await r.agent.close();
    r.approvals.close();
  });
});

describe("inboxApprove: deny and stop", () => {
  test("a runtime request: refused, and the agent's turn stops", async () => {
    const r = await rig();
    const c = r.c();
    const first = r.agent.run.current()?.id;
    const seen = record(r.agent.run);
    c?.driver.emit({ kind: "approval", requestId: "q1", type: "permission" });
    await until(async () => (await openAsks(r.inbox)).length === 1, "asked");
    const [a] = await openAsks(r.inbox);
    expect(a?.ask.options.map((o) => o.id)).toEqual([
      "allow",
      "always",
      "deny",
      "stop",
    ]);
    await answerAsk(r.inbox, "chat", {
      ask: a?.ask as never,
      seq: a?.seq as number,
      by: "p",
      choice: "stop",
    });
    await until(() => c?.answers.length === 1, "answered");
    expect(c?.answers[0]).toEqual({ requestId: "q1", decision: "deny" });
    // The reply may wake it again at once, so the stop is seen by its end.
    await until(() => seen.ended(first) !== undefined, "stopped", 5_000);
    expect(seen.ended(first)?.outcome).toBe("aborted");
    expect(c?.driver.aborts).toBe(1);
    const [card] = await r.inbox.history("chat", { after: 1, limit: 1 });
    expect(card?.text).toContain("Deny and stop · p");
    await r.agent.close();
    r.approvals.close();
  });

  test("a held call answered later: the turn running then stops; the retry is refused", async () => {
    const r = await rig();
    await r.agent.call("save", { text: "x" });
    const [a] = await openAsks(r.inbox);
    expect(a?.ask.options.map((o) => o.id)).toContain("stop");
    expect(r.agent.run.current()?.state).toBe("active");
    const first = r.agent.run.current()?.id;
    const seen = record(r.agent.run);
    await answerAsk(r.inbox, "chat", {
      ask: a?.ask as never,
      seq: a?.seq as number,
      by: "p",
      choice: "stop",
    });
    await until(async () => (await openAsks(r.inbox)).length === 0, "answered");
    await until(() => seen.ended(first) !== undefined, "stopped", 5_000);
    expect(seen.ended(first)?.outcome).toBe("aborted");
    expect(r.c()?.driver.aborts).toBe(1);
    await until(() => seen.startedAfter(first), "woken by the reply", 5_000);
    expect(r.turns()).toBe(2);
    await until(() => r.agent.run.current()?.state === "active", "turn");
    expect((await r.agent.call("save", { text: "x" })).result).toMatchObject({
      ok: false,
      error: { code: "denied" },
    });
    await r.agent.close();
    r.approvals.close();
  });
});

describe("inboxApprove: the runtime's own requests", () => {
  test("a permission request is asked and answered; one the runtime stops waiting on is closed", async () => {
    const r = await rig();
    const c = r.c();
    c?.requests.set("q1", { kind: "approval", tool: "Bash", text: "run ls" });
    c?.driver.emit({ kind: "approval", requestId: "q1", type: "permission" });
    await until(async () => (await openAsks(r.inbox)).length === 1, "asked");
    const [a] = await openAsks(r.inbox);
    expect(a?.ask).toMatchObject({ kind: "approval", for: "a" });
    expect(a?.ask.title).toContain("run ls");
    await answerAsk(r.inbox, "chat", {
      ask: a?.ask as never,
      seq: a?.seq as number,
      by: "p",
      choice: "allow",
    });
    await until(() => c?.answers.length === 1, "answered");
    expect(c?.answers[0]).toEqual({ requestId: "q1", decision: "allow" });
    c?.driver.emit({ kind: "approval_answered", requestId: "q1" });

    c?.driver.emit({ kind: "approval", requestId: "q2", type: "permission" });
    await until(
      async () => (await openAsks(r.inbox)).length === 1,
      "asked again",
    );
    c?.driver.emit({ kind: "approval_answered", requestId: "q2" });
    await until(async () => (await openAsks(r.inbox)).length === 0, "closed");
    const states = await asksIn(r.inbox, "chat");
    expect(states.map((x) => x.decision.state)).toEqual(["answered", "closed"]);
    // What the runtime serves itself is nobody's to answer.
    c?.requests.set("q3", null);
    c?.driver.emit({ kind: "approval", requestId: "q3", type: "fs/read" });
    await sleep(30);
    expect(await openAsks(r.inbox)).toHaveLength(0);
    await r.agent.close();
    r.approvals.close();
  });

  test("a question with options becomes a card; the choice goes back as its label", async () => {
    const r = await rig();
    const c = r.c();
    c?.requests.set("u1", {
      kind: "question",
      questions: [
        {
          id: "q",
          question: "Which one?",
          options: [{ label: "A" }, { label: "B" }],
          multiSelect: false,
          allowOther: false,
          secret: false,
        },
      ],
    });
    c?.driver.emit({ kind: "approval", requestId: "u1", type: "question" });
    await until(async () => (await openAsks(r.inbox)).length === 1, "asked");
    const [a] = await openAsks(r.inbox);
    expect(a?.ask.options).toEqual([
      { id: "1", label: "A" },
      { id: "2", label: "B" },
    ]);
    await answerAsk(r.inbox, "chat", {
      ask: a?.ask as never,
      seq: a?.seq as number,
      by: "p",
      choice: "2",
    });
    await until(() => c?.replies.length === 1, "replied");
    expect(c?.replies[0]).toEqual({
      requestId: "u1",
      answer: { answers: { q: { selected: ["B"] } } },
    });
    await r.agent.close();
    r.approvals.close();
  });
});

describe("workers' approvals go to people", () => {
  async function crewRig(
    mode?: "owner" | "deny",
    inbox: Inbox = createInbox({ store: createMemoryStore() }),
  ) {
    await inbox.saveStream(chat("lead"));
    const approvals = inboxApprove({ inbox });
    const runtime = scriptedAdapter();
    const team = crew({
      run: { wake: { quietMs: 5, maxWaitMs: 20 }, noticeMs: 5, tickMs: 0 },
      worker: {
        plugins: [files],
        toolPolicies: [confirmWrites],
        ...(mode ? { approvals: mode } : {}),
      },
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
      { author: "p", body: { text: "go" } },
      { basis: null },
    );
    await until(() => lead.run.current()?.state === "active", "lead turn");
    const started = await lead.call("task_start", { title: "t", brief: "do" });
    const t = (
      started.result as {
        value: { id: string; worker: string; origin?: string };
      }
    ).value;
    await lead.call("message_post", { text: "started" });
    const lc = runtime.conversations.get("agent:lead");
    lc?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => lead.run.current() === null, "lead idle");
    await until(() => runtime.conversations.has(`task:${t.id}`), "worker");
    const w = runtime.conversations.get(`task:${t.id}`);
    await until(() => (w?.sent().length ?? 0) === 1, "worker turn");
    return { inbox, approvals, lead, lc, t, w, team };
  }

  test("asked in the task's origin, answered by the person; the worker is woken, the lead is not", async () => {
    const r = await crewRig();
    expect(r.t.origin).toBe("chat");
    // A held call of the worker's.
    expect((await r.w?.call("save", { text: "x" }))?.result).toMatchObject({
      ok: false,
      error: { code: "held" },
    });
    const [a] = await openAsks(r.inbox, "chat");
    expect(a?.ask.for).toBe(r.t.worker);
    expect(a?.ask.title).toContain(`inbox:stream/${r.t.id}`);
    expect(await openAsks(r.inbox, r.t.id)).toHaveLength(0);
    await r.w?.call("task_report", { status: "progress", text: "waiting" });
    r.w?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await sleep(30);
    const leadTurns = r.lc?.sent().length;
    // Waiting, not reminded or failed.
    expect((await r.team.crew().get(r.t.id))?.status).toBe("waiting");
    expect(r.w?.sent()).toHaveLength(1);

    await answerAsk(r.inbox, "chat", {
      ask: a?.ask as never,
      seq: a?.seq as number,
      by: "p",
      choice: "allow",
    });
    await until(() => (r.w?.sent().length ?? 0) === 2, "worker woken");
    expect(r.w?.sent()[1]).toContain("allowed");
    expect((await r.w?.call("save", { text: "x" }))?.text).toBe("saved x");
    expect(r.lc?.sent().length).toBe(leadTurns);
    expect((await r.team.crew().get(r.t.id))?.status).toBe("running");

    // Its runtime's request is asked in the origin too.
    r.w?.driver.emit({ kind: "approval", requestId: "w1", type: "permission" });
    await until(
      async () => (await openAsks(r.inbox, "chat")).length === 1,
      "asked",
    );
    const [b] = await openAsks(r.inbox, "chat");
    await answerAsk(r.inbox, "chat", {
      ask: b?.ask as never,
      seq: b?.seq as number,
      by: "p",
      choice: "deny",
    });
    await until(() => r.w?.answers.length === 1, "answered");
    expect(r.w?.answers[0]).toEqual({ requestId: "w1", decision: "deny" });
    await r.lead.close();
    r.approvals.close();
  });

  test("deny and stop: a worker's held call stops its task, by the record", async () => {
    const r = await crewRig();
    await r.w?.call("save", { text: "x" });
    await r.w?.call("task_report", { status: "progress", text: "waiting" });
    r.w?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    const [a] = await openAsks(r.inbox, "chat");
    expect(a?.ask.home?.stopped).toEqual({ task: "cancelled" });
    await answerAsk(r.inbox, "chat", {
      ask: a?.ask as never,
      seq: a?.seq as number,
      by: "p",
      choice: "stop",
    });
    await until(
      async () => (await r.team.crew().get(r.t.id))?.status === "cancelled",
      "cancelled",
    );
    const timeline = await r.team.crew().timeline(r.t.id);
    expect(timeline.at(-1)).toMatchObject({ kind: "stopped", by: "p" });
    // Not woken to retry.
    await sleep(30);
    expect(r.w?.sent()).toHaveLength(1);
    await r.lead.close();
    r.approvals.close();
  });

  const endsOf = async (inbox: Inbox, task: string) =>
    (await inbox.history(task, { limit: 100 }))
      .map((e) => e.data?.task as string)
      .filter((k) => ["done", "failed", "cancelled"].includes(k));

  for (const first of ["cancelled", "done"] as const)
    test(`deny and stop, and done at once, ${first} written first: the task ends once`, async () => {
      const go = new Map<string, () => void>();
      const plain = createInbox({ store: createMemoryStore() });
      const r = await crewRig(undefined, {
        ...plain,
        append: async (...a) => {
          const kind = a[1].body.data?.task;
          if (kind === "done" || kind === "cancelled")
            await new Promise<void>((x) => go.set(kind, x));
          return plain.append(...a);
        },
      });
      await r.w?.call("save", { text: "x" });
      const [a] = await openAsks(r.inbox, "chat");
      const report = r.w?.call("task_report", { status: "done", text: "did" });
      await answerAsk(r.inbox, "chat", {
        ask: a?.ask as never,
        seq: a?.seq as number,
        by: "p",
        choice: "stop",
      });
      await until(() => go.size === 2, "both decided");
      const ended = async () => (await endsOf(r.inbox, r.t.id)).length > 0;
      go.get(first)?.();
      await until(ended, "the first");
      go.get(first === "done" ? "cancelled" : "done")?.();
      const told = await report;
      expect(told?.result.ok).toBe(first === "done");
      if (first === "cancelled") expect(told?.text).toContain("was stopped");
      // The refusal is told as any other, where there was nothing to stop.
      else
        await until(
          async () =>
            (await r.inbox.history(r.t.id, { limit: 100 })).some((e) =>
              e.text.includes("was refused"),
            ),
          "told of the refusal",
        );
      await sleep(30);
      expect(await endsOf(r.inbox, r.t.id)).toEqual([first]);
      expect((await r.team.crew().get(r.t.id))?.status).toBe(first);
      await r.lead.close();
      r.approvals.close();
    });

  test("deny and stop on an ask from before the task was reopened, and after a restart: refused, and the task goes on", async () => {
    const store = createMemoryStore();
    const r = await crewRig(undefined, createInbox({ store }));
    await r.w?.call("save", { text: "x" });
    const [a] = await openAsks(r.inbox, "chat");
    await r.w?.call("task_report", { status: "done", text: "did" });
    r.w?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => r.lead.activity().workers.length === 0, "released");
    await r.lead.close();
    r.approvals.close();

    const inbox = createInbox({ store });
    const approvals = inboxApprove({ inbox });
    await approvals.ready;
    await inbox.done("lead", r.t.id);
    await inbox.append(
      r.t.id,
      { author: "lead", body: { text: "more", data: { task: "reopened" } } },
      { basis: null },
    );
    await answerAsk(inbox, "chat", {
      ask: a?.ask as never,
      seq: a?.seq as number,
      by: "p",
      choice: "stop",
    });
    await until(
      async () =>
        (await inbox.history(r.t.id, { limit: 100 })).some((e) =>
          e.text.includes("was refused"),
        ),
      "told of the refusal",
    );
    expect(await endsOf(inbox, r.t.id)).toEqual(["done"]);
    approvals.close();
  });

  test("approvals: deny refuses without asking", async () => {
    const r = await crewRig("deny");
    r.w?.driver.emit({ kind: "approval", requestId: "w1", type: "permission" });
    await until(() => r.w?.answers.length === 1, "answered");
    expect(r.w?.answers[0]).toEqual({ requestId: "w1", decision: "deny" });
    expect((await r.w?.call("save", { text: "x" }))?.result).toMatchObject({
      ok: false,
      error: { code: "denied" },
    });
    expect(await openAsks(r.inbox, "chat")).toHaveLength(0);
    await r.lead.close();
    r.approvals.close();
  });
});
