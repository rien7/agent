import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore,
  createSqliteStore,
  type Inbox,
  type Stream,
} from "@rien7/agent-inbox";
import { watchAgentAsks } from "../src/ask-person.ts";
import {
  type AskData,
  answerAsk,
  askAt,
  askBody,
  asksIn,
  inboxApprove,
  openAsks,
  servedAsks,
} from "../src/index.ts";

const until = async (
  cond: () => boolean | Promise<boolean>,
  what: string,
  ms = 5_000,
) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};
const chat = (id: string, agent = "a"): Stream => ({
  id,
  kind: "chat",
  members: [
    { id: "p", kind: "person" },
    { id: "q", kind: "person" },
    { id: agent, kind: "agent" },
  ],
  bindings: [],
});
const askFor = (id: string, over: Partial<AskData> = {}): AskData => ({
  id,
  for: "a",
  kind: "agent",
  title: `${id}?`,
  options: [
    { id: "1", label: "yes" },
    { id: "2", label: "no" },
  ],
  ...over,
});
const say = (
  inbox: Inbox,
  text: string,
  over: { replyTo?: number; author?: string } = {},
  stream = "chat",
) =>
  inbox.append(
    stream,
    { author: "p", body: { text }, ...over },
    { basis: null },
  );
const ask = async (inbox: Inbox, data: AskData, stream = "chat") => {
  const r = await inbox.append(
    stream,
    { author: "a", body: askBody(data) },
    { basis: null },
  );
  if (r.status !== "added") throw new Error(r.status);
  return r.entry.seq;
};
const edit = (inbox: Inbox, target: number, data: AskData) =>
  inbox.append(
    "chat",
    { author: "a", kind: "edit", target, body: askBody(data) },
    { basis: null },
  );
const fill = async (inbox: Inbox, n: number) => {
  for (let i = 0; i < n; i++) await say(inbox, `line ${i}`);
};
const ids = async (inbox: Inbox, of: Parameters<typeof openAsks>[1]) =>
  (await openAsks(inbox, of)).map((a) => a.ask.id);
const CHAT = { stream: "chat" };

describe("openAsks", () => {
  test("those not answered and not ended, however old; answered or ended long after, they are not", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(chat("chat"));
    const seqs: number[] = [];
    for (const id of ["stays", "answered", "closed", "shown", "taken back"])
      seqs.push(await ask(inbox, askFor(id)));
    const [, answered = 0, closed = 0, shown = 0, back = 0] = seqs;
    // More than what is read for edits of an old entry elsewhere.
    await fill(inbox, 1_100);
    expect(await ids(inbox, CHAT)).toHaveLength(5);

    await say(inbox, "YES", { replyTo: answered });
    await edit(inbox, closed, askFor("closed", { done: "closed" }));
    await edit(inbox, shown, askFor("shown", { done: "answered" }));
    await inbox.append(
      "chat",
      { author: "a", kind: "retract", target: back, body: { text: "" } },
      { basis: null },
    );
    const open = await openAsks(inbox, CHAT);
    expect(open).toMatchObject([
      {
        stream: "chat",
        seq: 1,
        by: "a",
        ask: { id: "stays", title: "stays?" },
        decision: { state: "open" },
      },
    ]);
    expect(Date.parse(open[0]?.at ?? "")).toBeGreaterThan(0);

    // `askAt` finds the answer however far behind the ask it is.
    expect((await askAt(inbox, "chat", answered))?.decision).toMatchObject({
      state: "answered",
      choice: "1",
      by: "p",
    });
    expect((await askAt(inbox, "chat", closed))?.ask.done).toBe("closed");
    expect(await askAt(inbox, "chat", 50)).toBeNull();
    expect(await askAt(inbox, "chat", 99_999)).toBeNull();
  });

  test("a reply that is no answer, or by someone who may not give it, leaves it open; one changed into an answer does not", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(chat("chat"));
    const seq = await ask(inbox, askFor("x", { who: ["q"] }));
    await say(inbox, "what is that", { replyTo: seq, author: "q" });
    await say(inbox, "yes", { replyTo: seq });
    await say(inbox, "yes", { replyTo: seq, author: "a" });
    expect(await ids(inbox, CHAT)).toEqual(["x"]);
    await inbox.append(
      "chat",
      { author: "q", kind: "edit", target: 2, body: { text: "no" } },
      { basis: null },
    );
    expect(await ids(inbox, CHAT)).toEqual([]);
  });

  test("what was forgotten counts no more: `openAsks` and `askAt` say the same", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(chat("chat"));
    const answered = await ask(inbox, askFor("answered"));
    const closed = await ask(inbox, askFor("closed"));
    const reworded = await ask(inbox, askFor("reworded"));
    await say(inbox, "yes", { replyTo: answered }); // 4
    await edit(inbox, closed, askFor("closed", { done: "closed" })); // 5
    await say(inbox, "well", { replyTo: reworded }); // 6
    await inbox.append(
      "chat",
      { author: "p", kind: "edit", target: 6, body: { text: "yes" } },
      { basis: null },
    ); // 7
    const same = async () => {
      const open = await openAsks(inbox, CHAT);
      for (const seq of [answered, closed, reworded]) {
        const s = await askAt(inbox, "chat", seq);
        expect(open.some((o) => o.seq === seq)).toBe(
          s?.decision.state === "open" && !s.ask.done,
        );
      }
      return open.map((o) => o.ask.id);
    };
    expect(await same()).toEqual([]);
    await inbox.wipe("chat", 4);
    expect(await same()).toEqual(["answered"]);
    await inbox.wipe("chat", 7);
    expect(await same()).toEqual(["answered", "reworded"]);
    // An ask that says nothing is none; without the edit that ended it, it is one again.
    await inbox.wipe("chat", 5);
    expect(await same()).toEqual(["answered", "reworded"]);
    await inbox.purge({ wipedBefore: "9999" });
    expect(await same()).toEqual(["answered", "closed", "reworded"]);
  });

  test("an ask whose first words were forgotten is one by its edit", async () => {
    for (const first of [true, false]) {
      const inbox = createInbox({ store: createMemoryStore() });
      await inbox.saveStream(chat("chat"));
      const seq = await ask(inbox, askFor("x"));
      await edit(inbox, seq, askFor("x", { title: "put better?" }));
      if (first) await openAsks(inbox, CHAT);
      await inbox.wipe("chat", seq);
      expect((await askAt(inbox, "chat", seq))?.decision.state).toBe("open");
      expect(await ids(inbox, CHAT)).toEqual(["x"]);
    }
  });

  test("an answer stays one when who gave it has left", async () => {
    for (const first of [true, false]) {
      const inbox = createInbox({ store: createMemoryStore() });
      const st = chat("chat");
      await inbox.saveStream(st);
      const seq = await ask(inbox, askFor("x"));
      if (first) expect(await ids(inbox, CHAT)).toEqual(["x"]);
      await say(inbox, "yes", { replyTo: seq });
      if (first) expect(await ids(inbox, CHAT)).toEqual([]);
      await inbox.saveStream({
        ...st,
        members: st.members.filter((m) => m.id !== "p"),
      });
      expect((await askAt(inbox, "chat", seq))?.decision).toMatchObject({
        state: "answered",
        by: "p",
      });
      expect((await asksIn(inbox, "chat"))[0]?.decision.state).toBe("answered");
      expect(await ids(inbox, CHAT)).toEqual([]);
    }
  });

  test("an edit of an ask, or its being taken back, is no ask", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(chat("chat"));
    const seq = await ask(inbox, askFor("x"));
    const r = await edit(inbox, seq, askFor("x", { title: "put better?" }));
    if (r.status !== "added") throw new Error(r.status);
    expect(await askAt(inbox, "chat", r.entry.seq)).toBeNull();
    expect(await inbox.about("chat", r.entry.seq)).toBeNull();
    expect(await servedAsks(inbox).open(r.entry)).toBe(false);
    expect((await askAt(inbox, "chat", seq))?.ask.title).toBe("put better?");
  });

  test("a member's streams, oldest first; edits show; what is not an ask is none", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(chat("chat"));
    await inbox.saveStream(chat("two"));
    await inbox.saveStream(chat("not-its", "b"));
    await ask(inbox, askFor("first"));
    await new Promise((r) => setTimeout(r, 3));
    await ask(inbox, askFor("second"), "two");
    await inbox.append(
      "not-its",
      { author: "b", body: askBody(askFor("other")) },
      { basis: null },
    );
    for (const odd of ["a word", null, {}, { options: [null] }])
      await inbox.append(
        "chat",
        { author: "p", body: { text: "odd", data: { ask: odd } } },
        { basis: null },
      );
    await edit(inbox, 1, askFor("first", { title: "put better?" }));
    expect(
      (await openAsks(inbox, { member: "a" })).map((a) => [
        a.stream,
        a.ask.title,
      ]),
    ).toEqual([
      ["chat", "put better?"],
      ["two", "second?"],
    ]);
    expect(await ids(inbox, { member: "b" })).toEqual(["other"]);
    expect(await ids(inbox, { stream: "none" })).toEqual([]);
  });

  test("a database from before has its asks found, and a second process sees the same", async () => {
    const db = new Database(":memory:");
    const before = createInbox({ store: createSqliteStore({ db }) });
    await before.saveStream(chat("chat"));
    await ask(before, askFor("old"));
    await say(before, "yes", { replyTo: await ask(before, askFor("over")) });
    for (const x of [
      "TABLE inbox_mark",
      "INDEX inbox_entry_reply",
      "INDEX inbox_entry_target",
    ])
      db.exec(`DROP ${x}`);
    const one = createInbox({ store: createSqliteStore({ db }) });
    const two = createInbox({ store: createSqliteStore({ db }) });
    expect(await ids(one, CHAT)).toEqual(["old"]);
    await say(two, "yes", { replyTo: 1 });
    expect(await ids(one, CHAT)).toEqual([]);
    expect(await ids(two, CHAT)).toEqual([]);
    // By the indexes, not by going through the stream.
    for (const column of ["reply_to", "target"]) {
      const plan = db
        .prepare(
          `EXPLAIN QUERY PLAN SELECT * FROM inbox_entry WHERE stream = ? AND ${column} = ?`,
        )
        .all("chat", 1) as { detail: string }[];
      expect(plan[0]?.detail).toContain(
        column === "target" ? "inbox_entry_target" : "inbox_entry_reply",
      );
    }
  });
});

describe("an old ask still works", () => {
  test("answered hundreds of entries later, its outcome is shown", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(chat("chat"));
    const close = watchAgentAsks(inbox, "a");
    const seq = await ask(inbox, askFor("x"));
    await fill(inbox, 300);
    const [open] = await openAsks(inbox, CHAT);
    if (!open) throw new Error("not open");
    await answerAsk(inbox, "chat", { ...open, by: "p", choice: "2" });
    await until(
      async () => (await askAt(inbox, "chat", seq))?.ask.done === "answered",
      "shown",
    );
    close();
  });

  test("approvals: an answer to it counts; one an earlier process left open is closed at the start", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(chat("chat"));
    const answers: string[] = [];
    const request = (requestId: string) => ({
      kind: "runtime" as const,
      agent: "a",
      requestId,
      type: "permission",
      where: "chat",
      ask: { title: requestId },
      signal: new AbortController().signal,
      answer: async (d: "allow" | "deny") => {
        answers.push(`${requestId} ${d}`);
      },
    });
    const first = inboxApprove({ inbox });
    await first.ready;
    await first.approve(request("one") as never);
    await first.approve(request("two") as never);
    await fill(inbox, 300);
    const [one] = await openAsks(inbox, CHAT);
    if (!one) throw new Error("not open");
    await answerAsk(inbox, "chat", { ...one, by: "p", choice: "allow" });
    await until(() => answers.length === 1, "answered");
    expect(answers).toEqual(["one allow"]);
    await until(
      async () => (await openAsks(inbox, CHAT)).length === 1,
      "one left",
    );
    first.close();

    const second = inboxApprove({ inbox });
    await second.ready;
    expect(await openAsks(inbox, CHAT)).toEqual([]);
    second.close();
  });
});
