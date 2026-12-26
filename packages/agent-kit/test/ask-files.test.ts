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
  answerAsk,
  askActions,
  asksIn,
  createAgent,
  fileCache,
  localFiles,
} from "../src/index.ts";
import { asks } from "../src/plugins/asks.ts";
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
