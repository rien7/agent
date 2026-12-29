/** What a crew's worker asks: put to the people its task came from, and their answer to the worker. */
import { describe, expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore,
  type Inbox,
  type Stream,
} from "@rien7/agent-inbox";
import { scriptedBridge } from "@rien7/agent-inbox/testing";
import { taskStopped } from "@rien7/agent-run/crew";
import { invoke, type Tool } from "@rien7/agent-tools";
import { answerAsk, askActions, asksIn, createAgent } from "../src/index.ts";
import { type CrewPluginOptions, crew } from "../src/plugins/crew.ts";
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

const CHAT: Stream = {
  id: "chat",
  kind: "chat",
  members: [
    { id: "p", kind: "person", name: "P" },
    { id: "lead", kind: "agent" },
  ],
  bindings: [],
};
const fast = { quietMs: 5, maxWaitMs: 20 };

/** A lead on `inbox`, with its crew. */
async function team(inbox: Inbox, options: CrewPluginOptions = {}) {
  const runtime = scriptedAdapter();
  const plugin = crew({
    run: { wake: fast, noticeMs: 5, tickMs: 0 },
    ...options,
  });
  const lead = await createAgent({
    id: "lead",
    inbox,
    runtime,
    chat: "chat",
    plugins: [plugin],
    wake: fast,
    run: { noticeMs: 5, tickMs: 0 },
  });
  await lead.start();
  const worker = (task: string) => {
    const c = () => runtime.conversations.get(`task:${task}`);
    return {
      sent: () => c()?.sent() ?? [],
      report: async (input: object) =>
        (await c()?.call("task_report", input)) as {
          text: string;
          result: { ok: boolean };
        },
      end: () => c()?.driver.emit({ kind: "turn_ended", outcome: "completed" }),
    };
  };
  return {
    lead,
    crew: plugin.crew(),
    worker,
    /** As the lead's `task_send`, whatever turn it is in. */
    leadSend: (task: string, text: string, answers?: string[]) =>
      invoke(
        plugin.crew().leadTools()[1] as Tool<{ reader: string }>,
        { task, text, ...(answers ? { answers } : {}) },
        { scope: { reader: "lead" } },
      ),
    leadTurns: () =>
      runtime.conversations.get("agent:lead")?.sent().length ?? 0,
    listed: async () =>
      (
        await plugin.crew().leadSource().blocks({
          conversation: "agent:lead",
          now: new Date().toISOString(),
        })
      )[0]?.text ?? "",
  };
}

async function rig(
  options: CrewPluginOptions = {},
  o: { origin?: string | null; inbox?: Inbox } = {},
) {
  const inbox =
    o.inbox ?? createInbox({ store: createMemoryStore(), actions: askActions });
  await inbox.saveStream(CHAT);
  const a = await team(inbox, options);
  const origin = o.origin === undefined ? "chat" : o.origin;
  const t = await a.crew.create({
    title: "t",
    brief: "do",
    ...(origin === null ? {} : { origin }),
  });
  const w = a.worker(t.id);
  await until(() => w.sent().length === 1, "the worker's turn");
  return { ...a, inbox, t, w };
}
type Rig = Awaited<ReturnType<typeof rig>>;

const askIn = async (inbox: Inbox, i = 0) =>
  (await asksIn(inbox, "chat")).filter((a) => a.ask.kind === "worker")[i];
/** The worker asks and ends its turn; the ask is there. */
async function ask(r: Rig, input: object = {}, end = true) {
  const said = await r.w.report({
    status: "question",
    text: "Which colour?\nIt cannot be changed later.",
    ...input,
  });
  if (end) r.w.end();
  await until(async () => (await askIn(r.inbox)) !== undefined, "asked");
  return said;
}
const reply = (inbox: Inbox, seq: number, text: string) =>
  inbox.append(
    "chat",
    { author: "p", body: { text }, replyTo: seq },
    { basis: null },
  );
const status = async (r: Pick<Rig, "crew" | "t">) =>
  (await r.crew.get(r.t.id))?.status;
/** The ids of the questions people are asked now. */
const open = async (r: Pick<Rig, "crew" | "t">) =>
  ((await r.crew.get(r.t.id))?.asked ?? []).map((q) => q.id);
const answers = async (r: Pick<Rig, "crew" | "t">) =>
  (await r.crew.timeline(r.t.id)).filter((x) => x.kind === "answer");

describe("a worker's question goes to people", () => {
  test("asked in the origin as written, answered by an option; the worker goes on, the lead is not woken", async () => {
    const r = await rig();
    const said = await ask(r, {
      options: ["Red", "Blue"],
      recommended: "Blue",
    });
    expect(said.text).toContain("Asked the people");
    const a = await askIn(r.inbox);
    expect(a?.ask).toMatchObject({
      kind: "worker",
      for: r.t.worker,
      title: "Which colour?\nIt cannot be changed later.",
      options: [
        { id: "1", label: "Red" },
        { id: "2", label: "Blue" },
      ],
      recommended: "2",
      text: true,
      home: { stream: r.t.id },
      task: { ref: r.t.ref, title: "t" },
    });
    const [entry] = await r.inbox.history("chat", {
      after: (a?.seq as number) - 1,
      limit: 1,
    });
    expect(entry?.text).toBe(
      'Task "t" asks:\nWhich colour?\nIt cannot be changed later.\n[1] Red  [2] Blue',
    );
    // A message, so that it goes out to the chats there by default.
    expect(entry?.kind).toBe("message");
    expect(await status(r)).toBe("waiting");
    expect(await r.listed()).toContain(
      `asked people (${(await open(r))[0]}): Which colour? It cannot be changed later.`,
    );
    expect((await r.crew.timeline(r.t.id)).at(-1)).toMatchObject({
      kind: "question",
      text: "Which colour?\nIt cannot be changed later.",
      options: ["Red", "Blue"],
    });
    // Waiting: neither reminded nor failed.
    await sleep(40);
    expect(r.w.sent()).toHaveLength(1);

    await answerAsk(r.inbox, "chat", {
      ask: a?.ask as never,
      seq: a?.seq as number,
      by: "p",
      choice: "2",
    });
    await until(() => r.w.sent().length === 2, "the worker is woken");
    expect(r.w.sent()[1]).toContain("P answered your question");
    expect(r.w.sent()[1]).toContain("Blue");
    expect(await status(r)).toBe("running");
    expect(await answers(r)).toMatchObject([
      { by: "p", text: "Blue", quoted: { stream: "chat" } },
    ]);
    expect(await r.listed()).toContain("answered by P: Blue");
    await until(
      async () => (await askIn(r.inbox))?.ask.done === "answered",
      "closed",
    );
    expect((await askIn(r.inbox))?.decision).toMatchObject({
      state: "answered",
      by: "p",
    });
    await sleep(40);
    expect(r.leadTurns()).toBe(0);
    await r.lead.close();
  });

  test("answered in their own words, as written, with their files", async () => {
    const r = await rig();
    await ask(r);
    const seq = (await askIn(r.inbox))?.seq as number;
    await r.inbox.append(
      "chat",
      {
        author: "p",
        body: {
          text: "  neither:\n  see the file",
          attachments: [{ name: "c.txt", uri: "file:///c.txt" }],
        },
        replyTo: seq,
      },
      { basis: null },
    );
    await until(() => r.w.sent().length === 2, "woken");
    const e = (await r.inbox.history(r.t.id, { limit: 50 })).at(-1);
    expect(e).toMatchObject({
      data: { by: "p", said: "  neither:\n  see the file" },
      attachments: [{ name: "c.txt" }],
    });
    expect((await answers(r))[0]?.text).toBe("  neither:\n  see the file");
    expect(r.leadTurns()).toBe(0);
    await r.lead.close();
  });

  test("with `freeText: false` other words are no answer; what makes no sense is refused", async () => {
    const r = await rig();
    for (const bad of [
      { status: "progress", text: "x", options: ["A"] },
      { status: "question", text: "x", options: ["A", "a"] },
      { status: "question", text: "x", options: ["A"], recommended: "B" },
      { status: "question", text: "x", freeText: false },
    ])
      expect((await r.w.report(bad)).result.ok).toBe(false);
    await ask(r, { options: ["Red", "Blue"], freeText: false });
    const seq = (await askIn(r.inbox))?.seq as number;
    await reply(r.inbox, seq, "green");
    await sleep(40);
    expect(await status(r)).toBe("waiting");
    await reply(r.inbox, seq, "red");
    await until(async () => (await answers(r)).length === 1, "answered");
    expect((await answers(r))[0]?.text).toBe("Red");
    await r.lead.close();
  });

  test("a file alone is an answer; so is one that comes after a long record", async () => {
    const r = await rig();
    await ask(r);
    for (let i = 0; i < 210; i++)
      await r.inbox.append(
        r.t.id,
        {
          author: r.t.worker,
          kind: "event",
          body: { text: `${i}`, data: { task: "progress" } },
        },
        { basis: null },
      );
    const seq = (await askIn(r.inbox))?.seq as number;
    await r.inbox.append(
      "chat",
      {
        author: "p",
        body: {
          text: "",
          attachments: [{ name: "c.png", uri: "file:///c.png" }],
        },
        replyTo: seq,
      },
      { basis: null },
    );
    await until(async () => (await answers(r)).length === 1, "answered");
    await until(() => r.w.sent().length === 2, "woken");
    await r.lead.close();
  });

  test("what the worker, the ask and the lead's list say is the host's to word", async () => {
    const r = await rig({
      text: {
        answer: (by, said, q) => `${by?.id}|${q}|${said}`,
        answered: (by) => `ok ${by.id}`,
        asking: (t) => (t.title === "t" ? "" : "?"),
        late: (end) => `late ${end.why}`,
        listAsked: (q) => `open(${q.text})`,
        listTold: (by, said, q) => `${by.name}:${said}:${q}`,
        instruction: (by, said) => `<${by.id}>${said}`,
      },
    });
    await ask(r, { text: "Which?" });
    expect(await r.listed()).toContain("open(Which?)");
    await reply(r.inbox, (await askIn(r.inbox))?.seq as number, "blue");
    await until(() => r.w.sent().length === 2, "woken");
    expect(r.w.sent()[1]).toContain("p|Which?|blue");
    expect(await r.listed()).toContain("P:blue:Which?");
    await r.crew.send(r.t.id, "x", { by: "p" });
    expect((await r.inbox.history(r.t.id, { limit: 50 })).at(-1)?.text).toBe(
      "<p>x",
    );
    await until(
      async () =>
        (await r.inbox.history("chat", { limit: 50 }))[0]?.text ===
        "Which?\nok p",
      "closed",
    );
    await reply(r.inbox, 1, "red");
    await until(
      async () =>
        (await r.inbox.history("chat", { limit: 50 })).at(-1)?.text ===
        "late answered",
      "told",
    );
    await r.lead.close();
  });

  test("two questions are answered one by one", async () => {
    const r = await rig();
    await r.w.report({ status: "question", text: "One?" });
    await ask(r, { text: "Two?" });
    await until(async () => (await askIn(r.inbox, 1)) !== undefined, "both");
    await reply(r.inbox, (await askIn(r.inbox, 1))?.seq as number, "b");
    await until(async () => (await answers(r)).length === 1, "the second");
    expect(await status(r)).toBe("waiting");
    await reply(r.inbox, (await askIn(r.inbox))?.seq as number, "a");
    await until(async () => (await answers(r)).length === 2, "the first");
    expect(await status(r)).toBe("running");
    await r.lead.close();
  });
});

describe("one answer reaches the worker", () => {
  test("the lead's, first: the ask is closed as its, and a person's later one changes nothing", async () => {
    const r = await rig();
    await ask(r, { options: ["Red", "Blue"] });
    const seq = (await askIn(r.inbox))?.seq as number;
    const sent = await r.leadSend(r.t.ref, "Red", await open(r));
    expect(sent.result.ok).toBe(true);
    // The worker reads what it answers, and the record keeps the words alone.
    expect((await r.inbox.history(r.t.id, { limit: 50 })).at(-1)).toMatchObject(
      {
        author: { id: "lead" },
        text: 'The answer to your question "Which colour? It cannot be changed later.":\nRed',
        data: { said: "Red" },
      },
    );
    expect((await answers(r))[0]).toMatchObject({ by: "lead", text: "Red" });
    await until(
      async () => (await askIn(r.inbox))?.ask.done === "answered",
      "closed",
    );
    const a = await askIn(r.inbox);
    expect(a?.ask.answeredBy).toBe("lead");
    expect(await status(r)).toBe("running");
    const entries = (await r.inbox.history(r.t.id, { limit: 50 })).length;
    await reply(r.inbox, seq, "Blue");
    await sleep(40);
    expect(await r.inbox.history(r.t.id, { limit: 50 })).toHaveLength(entries);
    expect((await askIn(r.inbox))?.decision.state).toBe("closed");
    expect((await askIn(r.inbox))?.ask.answeredBy).toBe("lead");
    await r.lead.close();
  });

  for (const first of ["the lead", "a person"] as const)
    test(`both at once, ${first} written first`, async () => {
      const plain = createInbox({ store: createMemoryStore() });
      const go = new Map<string, () => void>();
      const r = await rig(
        {},
        {
          inbox: {
            ...plain,
            append: async (...a) => {
              if (a[1].key?.startsWith("answer:"))
                await new Promise<void>((x) => go.set(a[1].author, x));
              return plain.append(...a);
            },
          },
        },
      );
      await ask(r);
      const seq = (await askIn(r.inbox))?.seq as number;
      const sent = r.leadSend(r.t.ref, "mine", await open(r));
      await until(() => go.has("lead"), "the lead decided");
      await reply(r.inbox, seq, "theirs");
      await until(() => go.has("crew"), "the person's is taken");
      const order = first === "the lead" ? ["lead", "crew"] : ["crew", "lead"];
      go.get(order[0] as string)?.();
      await until(async () => (await status(r)) === "running", "answered");
      go.get(order[1] as string)?.();
      const told = await sent;
      expect(told.result.ok).toBe(first === "the lead");
      if (first === "a person")
        expect(JSON.stringify(told.result)).toContain("theirs");
      await sleep(40);
      const got = (await r.crew.timeline(r.t.id))
        .filter((x) => x.kind === "answer" || x.kind === "instruction")
        .map((x) => x.text);
      expect(got).toEqual([first === "the lead" ? "mine" : "theirs"]);
      await until(
        async () => (await askIn(r.inbox))?.ask.done === "answered",
        "closed",
      );
      expect((await askIn(r.inbox))?.ask.answeredBy).toBe(
        first === "the lead" ? "lead" : undefined,
      );
      await r.lead.close();
    });

  test("what does not say that it answers leaves the question open, the lead's and a person's", async () => {
    const r = await rig();
    await ask(r, { text: "What budget?" });
    await r.crew.send(r.t.id, "near the river", { by: "p" });
    await r.leadSend(r.t.ref, "and quiet");
    // Held once, by what the person said.
    expect((await r.leadSend(r.t.ref, "and quiet")).result.ok).toBe(true);
    await until(() => r.w.sent().length > 1, "the worker is told");
    await sleep(40);
    expect(await status(r)).toBe("waiting");
    expect(await open(r)).toHaveLength(1);
    const a = await askIn(r.inbox);
    expect(a?.ask.done).toBeUndefined();
    expect(a?.decision.state).toBe("open");
    await reply(r.inbox, a?.seq as number, "300");
    await until(async () => (await status(r)) === "running", "answered");
    expect((await answers(r)).map((x) => x.text)).toEqual(["300"]);
    await r.lead.close();
  });

  test("a host names what a person answers; of two questions the other stays open", async () => {
    const r = await rig();
    await r.w.report({ status: "question", text: "One?" });
    await ask(r, { text: "Two?" });
    await until(async () => (await askIn(r.inbox, 1)) !== undefined, "both");
    const [one, two] = (await open(r)) as [string, string];
    expect(
      (await r.crew.send(r.t.id, "b", { by: "p", answers: two })).status,
    ).toBe("added");
    await until(
      async () => (await askIn(r.inbox, 1))?.ask.answeredBy === "p",
      "the second is closed",
    );
    expect((await askIn(r.inbox))?.ask.done).toBeUndefined();
    expect(await status(r)).toBe("waiting");
    expect((await answers(r))[0]).toMatchObject({ by: "p", text: "b" });
    expect((await r.inbox.history(r.t.id, { limit: 50 })).at(-1)?.text).toBe(
      'P answered your question "Two?":\nb',
    );
    // One that is answered is not answered again, whoever says it does.
    const n = (await r.inbox.history(r.t.id, { limit: 50 })).length;
    expect(
      await r.crew.send(r.t.id, "c", { by: "p", answers: [one, two] }),
    ).toMatchObject({ status: "held", entries: [{ data: { said: "b" } }] });
    await expect(
      r.crew.send(r.t.id, "c", { by: "p", answers: "q-none" }),
    ).rejects.toThrow("no question q-none");
    expect((await r.leadSend(r.t.ref, "c", ["q-none"])).result).toMatchObject({
      ok: false,
      error: { code: "invalid_input" },
    });
    expect(await r.inbox.history(r.t.id, { limit: 50 })).toHaveLength(n);
    await r.lead.close();
  });

  test("one message can answer several, when it names them", async () => {
    const r = await rig();
    await r.w.report({ status: "question", text: "One?" });
    await ask(r, { text: "Two?" });
    await until(async () => (await askIn(r.inbox, 1)) !== undefined, "both");
    await r.leadSend(r.t.ref, "yes to both", await open(r));
    for (const i of [0, 1])
      await until(
        async () => (await askIn(r.inbox, i))?.ask.answeredBy === "lead",
        `closed ${i}`,
      );
    expect(await status(r)).toBe("running");
    expect(await answers(r)).toHaveLength(1);
    await r.lead.close();
  });
});

/** What the crew said in the chat about a question that is over. */
const notes = async (inbox: Inbox) =>
  (await inbox.history("chat", { limit: 50 })).filter(
    (e) => e.author.id === "crew" && !e.data?.ask,
  );

describe("a closed question says so", () => {
  test("to who replies after it was answered; the reply that answered it gets nothing", async () => {
    const r = await rig();
    await ask(r, { options: ["Red", "Blue"], freeText: false });
    const seq = (await askIn(r.inbox))?.seq as number;
    await reply(r.inbox, seq, "blue");
    await until(async () => (await status(r)) === "running", "answered");
    await sleep(40);
    expect(await notes(r.inbox)).toHaveLength(0);
    // Also one that would have been no answer.
    const late = await reply(r.inbox, seq, "hm, green");
    await until(async () => (await notes(r.inbox)).length === 1, "told");
    expect((await notes(r.inbox))[0]).toMatchObject({
      text: "Already answered by P: Blue",
      kind: "message",
      replyTo: late.status === "added" ? late.entry.seq : 0,
      mentions: ["p"],
    });
    await sleep(40);
    // Neither the reply nor what the crew says to it is the lead's to answer.
    expect(r.leadTurns()).toBe(0);
    expect(await answers(r)).toHaveLength(1);
    await r.lead.close();
  });

  for (const how of ["stopped", "reopened"] as const)
    test(`to who replies after the task was ${how}`, async () => {
      const r = await rig();
      await ask(r);
      const seq = (await askIn(r.inbox))?.seq as number;
      await r.crew.stop(r.t.id, undefined, { by: "p" });
      if (how === "reopened") await r.crew.send(r.t.id, "again", { by: "p" });
      await reply(r.inbox, seq, "blue");
      await until(async () => (await notes(r.inbox)).length === 1, "told");
      expect((await notes(r.inbox))[0]?.text).toBe(
        "This question is closed: the task was stopped.",
      );
      expect(await answers(r)).toHaveLength(0);
      await r.lead.close();
    });

  test("to who replied while no process ran, once", async () => {
    const store = createMemoryStore();
    const r = await rig({}, { inbox: createInbox({ store }) });
    await ask(r);
    const seq = (await askIn(r.inbox))?.seq as number;
    await r.crew.stop(r.t.id);
    await r.lead.close();
    const inbox = createInbox({ store });
    await reply(inbox, seq, "blue");
    for (const _ of [1, 2]) {
      const b = await team(inbox);
      await until(async () => (await notes(inbox)).length === 1, "told");
      await b.lead.close();
    }
    expect(await notes(inbox)).toHaveLength(1);
  });

  for (const how of ["stopped", "answered by the lead", "answered there"])
    test(`in a chat whose bridge cannot edit: ${how}`, async () => {
      const inbox = createInbox({ store: createMemoryStore() });
      const r = await rig({}, { inbox });
      const plain = scriptedBridge({ id: "plain" });
      const other = scriptedBridge({ id: "other", edit: true });
      await inbox.saveStream({
        ...((await inbox.stream("chat")) as Stream),
        bindings: [
          { bridge: "plain", chat: "c" },
          { bridge: "other", chat: "o" },
        ],
      });
      await ask(r);
      const sync = () => inbox.sync([plain, other]);
      await sync();
      const shown = plain.sent.at(-1);
      expect(shown?.part.text).toContain('Task "t" asks:\nWhich colour?');
      if (how === "stopped") await r.crew.stop(r.t.id);
      else if (how === "answered there")
        await reply(inbox, (await askIn(inbox))?.seq as number, "blue");
      else await r.leadSend(r.t.ref, "blue", await open(r));
      await until(
        async () => (await askIn(inbox))?.ask.done !== undefined,
        "closed",
      );
      await sync();
      await sleep(40);
      await sync();
      const said = plain.sent.slice(1).map((x) => x.part);
      if (how === "answered there")
        // The answer itself is there to read.
        expect(said.map((p) => p.text)).toEqual(["blue"]);
      else {
        expect(said).toMatchObject([
          {
            text:
              how === "stopped"
                ? "No longer asked: the task was stopped."
                : "→ blue · lead",
            replyTo: shown?.externalId,
          },
        ]);
        // Where the edit shows, nothing more is said.
        expect(other.sent).toHaveLength(1);
      }
      // A stop that is not its own wakes the lead; what is said of it here does not.
      expect(r.leadTurns()).toBe(how === "stopped" ? 1 : 0);
      await r.lead.close();
    });
});

describe("where people cannot be asked, the lead is", () => {
  for (const [what, options, origin] of [
    ["a task with no origin", {}, null],
    ["an origin of agents", {}, "peers"],
    ["`questions: lead`", { questions: "lead" }, "chat"],
  ] as const)
    test(what, async () => {
      const inbox = createInbox({ store: createMemoryStore() });
      await inbox.saveStream({
        id: "peers",
        kind: "chat",
        members: [
          { id: "lead", kind: "agent" },
          { id: "other", kind: "agent" },
        ],
        bindings: [],
      });
      const r = await rig(options, { origin, inbox });
      const said = await r.w.report({
        status: "question",
        text: "Which?",
        options: ["Red", "Blue"],
        recommended: "Red",
      });
      expect(said.text).toBe("Reported.");
      r.w.end();
      await until(() => r.leadTurns() === 1, "the lead is woken");
      expect(await status(r)).toBe("question");
      expect(await r.listed()).toContain("asks: Which?");
      expect((await r.inbox.history(r.t.id, { limit: 50 })).at(-1)?.text).toBe(
        "Which?\n[1] Red (recommended)  [2] Blue",
      );
      expect(await askIn(r.inbox)).toBeUndefined();
      await r.leadSend(r.t.ref, "Red");
      await until(() => r.w.sent().length === 2, "answered");
      await r.lead.close();
    });

  test("the origin is gone by the time it is asked", async () => {
    const plain = createInbox({ store: createMemoryStore() });
    let gone = false;
    const r = await rig(
      {},
      {
        inbox: {
          ...plain,
          append: async (...a) => {
            const e = await plain.append(...a);
            if (a[1].body.data?.task_waiting) gone = true;
            return e;
          },
          stream: async (id) =>
            gone && id === "chat" ? null : plain.stream(id),
        },
      },
    );
    await r.w.report({ status: "question", text: "Which?" });
    r.w.end();
    await until(async () => (await status(r)) === "question", "the lead's");
    await until(() => r.leadTurns() === 1, "the lead is woken");
    // Not reminded, nor failed: it waits for the lead.
    await sleep(40);
    expect(r.w.sent()).toHaveLength(1);
    await r.lead.close();
  });
});

describe("a question ends with its round", () => {
  for (const how of ["stopped", "stopped by a host's entry", "done"] as const)
    test(`${how}: the ask is closed and says so; a later answer changes nothing, not when it is reopened either`, async () => {
      const r = await rig();
      await ask(r, {}, how !== "done");
      const seq = (await askIn(r.inbox))?.seq as number;
      if (how === "stopped") await r.crew.stop(r.t.id, "no need", { by: "p" });
      else if (how === "done")
        expect(
          (await r.w.report({ status: "done", text: "guessed" })).result.ok,
        ).toBe(true);
      else
        await r.inbox.append(
          r.t.id,
          {
            author: "crew",
            kind: "event",
            body: { text: "stop", data: taskStopped("p") },
          },
          { basis: null },
        );
      await until(
        async () => (await askIn(r.inbox))?.ask.done === "closed",
        "closed",
      );
      const [shown] = await r.inbox.history("chat", {
        after: seq - 1,
        limit: 1,
      });
      expect(shown?.text).toContain(
        how === "done" ? "the task is done" : "the task was stopped",
      );
      const entries = (await r.inbox.history(r.t.id, { limit: 50 })).length;
      await reply(r.inbox, seq, "blue");
      await sleep(40);
      expect(await r.inbox.history(r.t.id, { limit: 50 })).toHaveLength(
        entries,
      );
      expect((await askIn(r.inbox))?.decision.state).toBe("closed");
      await r.crew.send(r.t.id, "again", { by: "p" });
      await until(async () => (await status(r)) === "running", "reopened");
      expect((await r.crew.get(r.t.id))?.asked).toBeUndefined();
      await r.lead.close();
    });
});

describe("across a restart", () => {
  test("answered while no process ran: the worker has it at the next start, once, and nothing before", async () => {
    const store = createMemoryStore();
    const r = await rig({}, { inbox: createInbox({ store }) });
    await ask(r);
    const seq = (await askIn(r.inbox))?.seq as number;
    await r.lead.close();

    // Started and closed with no answer: the worker is not told to go on.
    const idle = await team(createInbox({ store }));
    await sleep(40);
    expect(idle.worker(r.t.id).sent()).toHaveLength(0);
    expect((await idle.crew.get(r.t.id))?.status).toBe("waiting");
    await idle.lead.close();

    const inbox = createInbox({ store });
    await reply(inbox, seq, "blue");
    const b = await team(inbox);
    const w = b.worker(r.t.id);
    await until(() => w.sent().length === 1, "woken");
    expect(w.sent()[0]).toContain("blue");
    expect(await answers({ crew: b.crew, t: r.t })).toHaveLength(1);
    await until(
      async () => (await askIn(inbox))?.ask.done === "answered",
      "closed",
    );
    await b.lead.close();

    const c = await team(inbox);
    await sleep(40);
    expect(await answers({ crew: c.crew, t: r.t })).toHaveLength(1);
    await c.lead.close();
  });

  test("stopped while no process ran: the ask is closed at the next start", async () => {
    const store = createMemoryStore();
    const r = await rig({}, { inbox: createInbox({ store }) });
    await ask(r);
    await r.lead.close();
    const inbox = createInbox({ store });
    await inbox.append(
      r.t.id,
      {
        author: "crew",
        kind: "event",
        body: { text: "stop", data: taskStopped("p") },
      },
      { basis: null },
    );
    const b = await team(inbox);
    await until(
      async () => (await askIn(inbox))?.ask.done === "closed",
      "closed",
    );
    await b.lead.close();
  });

  test("started again with `questions: lead`: what was open is the lead's", async () => {
    const store = createMemoryStore();
    const r = await rig({}, { inbox: createInbox({ store }) });
    await ask(r);
    await r.lead.close();
    const b = await team(createInbox({ store }), { questions: "lead" });
    await until(() => b.leadTurns() === 1, "the lead is woken");
    expect((await b.crew.get(r.t.id))?.status).toBe("question");
    await b.lead.close();
  });
});
