import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createInbox,
  createMemoryStore,
  type InboxFiles,
  type Stream,
} from "@rien7/agent-inbox";
import {
  type AskData,
  answerAsk,
  askActions,
  askBody,
  askOf,
  asksIn,
  createAgent,
  fileCache,
  inboxApprove,
  localFiles,
} from "../src/index.ts";
import { askPersonTool, asks } from "../src/plugins/asks.ts";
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
const room = (id: string, people: string[]): Stream => ({
  id,
  kind: "chat",
  members: [
    ...people.map((p) => ({ id: p, kind: "person" as const })),
    { id: "a", kind: "agent" },
  ],
  bindings: [],
});

async function rig(o: { stream?: Stream; files?: InboxFiles } = {}) {
  const inbox = createInbox({
    store: createMemoryStore(),
    actions: askActions,
  });
  const st = o.stream ?? room("chat", ["p"]);
  await inbox.saveStream(st);
  const runtime = scriptedAdapter();
  const agent = await createAgent({
    id: "a",
    inbox,
    runtime,
    plugins: [asks()],
    ...(o.stream ? {} : { chat: "chat" }),
    ...(o.files ? { files: o.files } : {}),
    ...fast,
  });
  await agent.start();
  const c = () => runtime.conversations.get("agent:a");
  const turns = () => c()?.sent().length ?? 0;
  const end = async () => {
    c()?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => agent.run.current() === null, "idle");
  };
  return { inbox, agent, runtime, c, turns, end, stream: st.id };
}

describe("ask_person", () => {
  test("an answer given while no process ran is shown once the next one starts", async () => {
    const store = createMemoryStore();
    const boot = async () => {
      const inbox = createInbox({ store, actions: askActions });
      const agent = await createAgent({
        id: "a",
        inbox,
        runtime: scriptedAdapter(),
        plugins: [asks()],
        chat: "chat",
        ...fast,
      });
      await agent.start();
      return { inbox, agent };
    };
    const first = await boot();
    await first.inbox.saveStream(room("chat", ["p"]));
    await first.inbox.append(
      "chat",
      { author: "p", body: { text: "which one?" } },
      { basis: null },
    );
    await until(() => first.agent.run.current()?.state === "active", "turn");
    await first.agent.call("ask_person", {
      question: "Which colour?",
      options: ["Red", "Blue"],
    });
    await first.agent.close();
    const [ask] = await asksIn(first.inbox, "chat");
    await answerAsk(first.inbox, "chat", {
      ask: ask?.ask as never,
      seq: ask?.seq as number,
      by: "p",
      choice: "1",
    });
    expect((await asksIn(first.inbox, "chat"))[0]?.ask.done).toBeUndefined();
    const second = await boot();
    await until(
      async () =>
        (await asksIn(second.inbox, "chat"))[0]?.ask.done === "answered",
      "marked after restart",
    );
    await second.agent.close();
  });

  test("asks as the agent's message, returns at once; the reply wakes it and the ask shows the outcome", async () => {
    const r = await rig();
    await r.inbox.append(
      "chat",
      { author: "p", body: { text: "which one?" } },
      { basis: null },
    );
    await until(() => r.agent.run.current()?.state === "active", "turn");
    const out = await r.agent.call("ask_person", {
      question: "Which colour?",
      options: ["Red", "Blue"],
    });
    expect(out.result).toMatchObject({ ok: true });
    expect(out.text).toContain("reply");
    await r.end();

    const [ask] = await asksIn(r.inbox, "chat");
    expect(ask?.by).toBe("a");
    expect(ask?.ask).toMatchObject({
      kind: "agent",
      for: "a",
      title: "Which colour?",
      options: [
        { id: "1", label: "Red" },
        { id: "2", label: "Blue" },
      ],
    });
    const [entry] = await r.inbox.history("chat", {
      after: (ask?.seq as number) - 1,
      limit: 1,
    });
    expect(entry?.text).toContain("[2] Blue");

    await answerAsk(r.inbox, "chat", {
      ask: ask?.ask as never,
      seq: ask?.seq as number,
      by: "p",
      choice: "2",
    });
    await until(() => r.turns() === 2, "woken by the answer");
    expect(r.c()?.sent()[1]).toContain("Blue");
    await until(
      async () => (await asksIn(r.inbox, "chat"))[0]?.ask.done === "answered",
      "ask marked",
    );
    const [after] = await asksIn(r.inbox, "chat");
    expect(after?.decision).toMatchObject({ state: "answered", choice: "2" });
    const [shown] = await r.inbox.history("chat", {
      after: (ask?.seq as number) - 1,
      limit: 1,
    });
    expect(shown?.text).toContain("→ Blue");
    await r.agent.close();
  });

  test("in a group, only `to` may answer, and a reply to the agent's ask wakes it", async () => {
    const r = await rig({ stream: room("g", ["p", "q"]) });
    await r.inbox.append(
      "g",
      { author: "p", body: { text: "hey" }, mentions: ["a"] },
      { basis: null },
    );
    await until(() => r.agent.run.current()?.state === "active", "turn");
    expect(
      (
        await r.agent.call("ask_person", {
          question: "Ship it?",
          options: ["yes", "no"],
          to: ["a"],
          target: "g",
        })
      ).result,
    ).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    await r.agent.call("ask_person", {
      question: "Ship it?",
      options: ["yes", "no"],
      to: ["q"],
      target: "g",
    });
    await r.end();
    const [ask] = await asksIn(r.inbox, "g");
    expect(ask?.ask.who).toEqual(["q"]);

    // p is not asked: no answer; q's reply (no mention) wakes the agent.
    await r.inbox.append(
      "g",
      { author: "p", body: { text: "yes" }, replyTo: ask?.seq as number },
      { basis: null },
    );
    await r.inbox.append(
      "g",
      { author: "q", body: { text: "no" }, replyTo: ask?.seq as number },
      { basis: null },
    );
    await until(() => r.turns() === 2, "woken by the reply");
    await until(
      async () => (await asksIn(r.inbox, "g"))[0]?.ask.done === "answered",
      "ask marked",
    );
    expect((await asksIn(r.inbox, "g"))[0]?.decision).toMatchObject({
      state: "answered",
      by: "q",
      choice: "2",
    });
    await r.agent.close();
  });
});

describe("files", () => {
  test("message_post sends files `attach` allows; attachment_open fetches once; images reach the runtime", async () => {
    const work = await mkdtemp(join(tmpdir(), "kit-work-"));
    const cache = await mkdtemp(join(tmpdir(), "kit-cache-"));
    await writeFile(join(work, "report.txt"), "hello");
    let fetched = 0;
    const r = await rig({
      files: {
        attach: localFiles({ roots: [work] }),
        open: fileCache({
          dir: cache,
          fetch: async (a) => {
            fetched++;
            return a.uri === "tg:42" ? new TextEncoder().encode("img") : null;
          },
        }),
      },
    });
    await r.inbox.append(
      "chat",
      {
        author: "p",
        body: {
          text: "look",
          attachments: [
            { name: "pic.png", uri: "tg:42", mediaType: "image/png" },
            { name: "gone.pdf", uri: "tg:0" },
          ],
        },
      },
      { basis: null },
    );
    await until(() => r.agent.run.current()?.state === "active", "turn");
    const first = r.c()?.host.sends[0];
    expect(first?.images?.[0]?.path).toContain("pic.png");

    const opened = await r.agent.call("attachment_open", {
      seq: 1,
      name: "pic.png",
    });
    expect(opened.result).toMatchObject({ ok: true });
    const path = (opened.result as { value: { path: string }[] }).value[0]
      ?.path as string;
    expect(await readFile(path, "utf8")).toBe("img");
    expect(fetched).toBe(1);
    expect(
      (await r.agent.call("attachment_open", { seq: 1, name: "gone.pdf" }))
        .result,
    ).toMatchObject({ ok: false, error: { code: "unavailable" } });

    expect(
      (
        await r.agent.call("message_post", {
          text: "here",
          files: ["/etc/hostname"],
        })
      ).result,
    ).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    expect(
      (await r.agent.call("message_post", { files: ["report.txt"] })).result,
    ).toMatchObject({ ok: true });
    await r.end();
    const all = await r.inbox.history("chat", { after: 0, limit: 10 });
    const sent = all.find((e) => e.author.id === "a");
    expect(sent?.attachments).toMatchObject([
      { name: "report.txt", mediaType: "text/plain", size: 5 },
    ]);
    await r.agent.close();
  });

  test("without files: no file input and no attachment_open", async () => {
    const r = await rig();
    const names = r.agent.tools().map((t) => t.tool.name);
    expect(names).toContain("ask_person");
    expect(names).not.toContain("attachment_open");
    const post = r.agent.tools().find((t) => t.tool.name === "message_post");
    expect(
      JSON.stringify(post?.tool.input.json()).includes('"files"'),
    ).toBeFalse();
    await r.agent.close();
  });
});

describe("a recommended option", () => {
  const ask = (recommended?: string, lasting = false): AskData => ({
    id: "k",
    for: "a",
    kind: "agent",
    title: "Which?",
    options: [
      { id: "1", label: "Red" },
      { id: "2", label: "Blue", ...(lasting ? { lasting: true } : {}) },
    ],
    ...(recommended === undefined ? {} : { recommended }),
  });
  const entry = (a: AskData) => ({ body: { text: "", data: { ask: a } } });

  test("is kept with the ask, and its button comes first; the text is as it was", () => {
    const body = askBody(ask("2"));
    expect(askOf(body)?.recommended).toBe("2");
    expect(body.text).toBe(askBody(ask()).text);
    expect(askActions(entry(ask("2")) as never)).toEqual([
      { id: "2", label: "Blue" },
      { id: "1", label: "Red" },
    ]);
    expect(askActions(entry(ask()) as never)?.map((o) => o.id)).toEqual([
      "1",
      "2",
    ]);
  });

  test("never one that grants lastingly, nor one that is not there: written, it throws; read, it is dropped", () => {
    const always: AskData = {
      ...ask("always"),
      options: [
        { id: "allow", label: "Allow" },
        { id: "always", label: "Always allow" },
      ],
    };
    for (const bad of [ask("2", true), always, ask("9")]) {
      expect(() => askBody(bad)).toThrow();
      expect(askOf({ data: { ask: bad } })).toEqual({
        ...bad,
        recommended: undefined,
      } as never);
      expect(askActions(entry(bad) as never)?.map((o) => o.id)).toEqual(
        bad.options.map((o) => o.id),
      );
    }
  });

  test("ask_person: by its label; a lasting one is refused, in the host's words too", async () => {
    const r = await rig();
    await r.inbox.append(
      "chat",
      { author: "p", body: { text: "go" } },
      { basis: null },
    );
    await until(() => r.agent.run.current()?.state === "active", "turn");
    const options = ["Once", "Always", "No"];
    const call = (recommended: string, question = recommended) =>
      r.agent.call("ask_person", { question, options, recommended });
    for (const bad of ["Always", "Maybe"])
      expect((await call(bad)).result).toMatchObject({
        error: { code: "invalid_input", issues: [{ path: "recommended" }] },
      });
    expect(await asksIn(r.inbox, "chat")).toHaveLength(0);
    expect((await call("Once")).result.ok).toBe(true);
    const [a] = await asksIn(r.inbox, "chat");
    expect(a?.ask).toMatchObject({
      recommended: "1",
      options: [{ id: "1" }, { id: "2", lasting: true }, { id: "3" }],
    });
    await r.agent.close();

    const tool = askPersonTool(r.inbox, { lasting: (l) => l === "Toujours" });
    const out = await tool.run(
      { question: "?", options: ["Oui", "Toujours"], recommended: "Toujours" },
      {
        call: { id: "1", tool: tool.name },
        scope: { reader: "a", stream: "chat" },
        signal: new AbortController().signal,
        invoke: async () => {
          throw new Error("unused");
        },
      },
    );
    expect(out).toMatchObject({ error: { code: "invalid_input" } });
  });

  test("approvals recommend nothing; their lasting option says it is one", async () => {
    const r = await rig();
    const approvals = inboxApprove({ inbox: r.inbox });
    await approvals.approve({
      kind: "runtime",
      agent: "a",
      turn: { agent: "a", conversation: "c", turn: "t", stream: "chat" },
      requestId: "q",
      type: "permission",
      ask: { kind: "approval" },
      signal: new AbortController().signal,
      answer: async () => {},
    });
    const [a] = await asksIn(r.inbox, "chat");
    expect(a?.ask.recommended).toBeUndefined();
    expect(a?.ask.options.filter((o) => o.lasting).map((o) => o.id)).toEqual([
      "always",
    ]);
    approvals.close();
    await r.agent.close();
  });
});
