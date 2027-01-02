import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { bridgeContract } from "@rien7/agent-inbox/testkit";
import type { InboundFile } from "../src/messenger/index.ts";
import {
  type TelegramBridgeOptions,
  telegramBot,
  telegramBridge,
  telegramPeer,
} from "../src/telegram/index.ts";
import { home, until } from "./fakes/home.ts";
import { fakeTelegram, TOKEN } from "./fakes/telegram.ts";

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3]);
const CHAT = { chat: "7" };

let tg: ReturnType<typeof fakeTelegram>;
const open: { close(): unknown }[] = [];
beforeEach(() => {
  tg = fakeTelegram();
});
afterEach(async () => {
  for (const x of open.splice(0)) await x.close();
  tg.close();
});

const make = (o: Partial<TelegramBridgeOptions> = {}) =>
  telegramBridge({
    token: TOKEN,
    from: ["7"],
    baseUrl: tg.url,
    pollSeconds: 5,
    emptyPollGapMs: 1,
    ...o,
  });

/** A bridge, a stream with its chat, and connected unless said. */
async function setup(o: Partial<TelegramBridgeOptions> = {}, connect = true) {
  const bridge = make(o);
  const h = await home(bridge, CHAT);
  if (connect) open.push(h.run());
  return { bridge, ...h };
}

describe("the bridge contract", () => {
  bridgeContract(test, () => ({
    bridge: make(),
    target: CHAT,
    peer: "@other_bot",
    other: {
      say: async (text) => {
        tg.say(text);
      },
    },
  }));
});

describe("in", () => {
  test("the bot added to a group, or a group made with it, is an event from who added it; another joining is nothing", async () => {
    const { inbox, given } = await setup();
    const group = { id: 7, type: "group", title: "Family" };
    tg.say({
      chat: group,
      new_chat_members: [{ id: 9, is_bot: false, first_name: "Kim" }],
    });
    tg.say({
      chat: group,
      new_chat_members: [{ id: 4242, is_bot: true, first_name: "Bot" }],
    });
    tg.say({ chat: group, group_chat_created: true });
    await until(() => given.length === 2, "both");
    const entries = await inbox.history("s", { limit: 5 });
    expect(entries.map((e) => [e.kind, e.author.id, e.text])).toEqual([
      ["event", "telegram:7", "[added you to this chat]"],
      ["event", "telegram:7", "[added you to this chat]"],
    ]);
    expect(given.map((g) => [g.added, g.chatName])).toEqual([
      [true, "Family"],
      [true, "Family"],
    ]);
  });

  test("a group's title is the stream's", async () => {
    const { view, inbox } = await setup();
    tg.say({ text: "hi all", chat: { id: 7, type: "group", title: "Family" } });
    await until(async () => (await view()).length === 1, "it");
    expect((await inbox.stream("s"))?.title).toBe("Family");
  });

  test("whom a message names is mentioned; an @ of the bot, a command to it or an answer to it names the bot", async () => {
    const { view, say } = await setup();
    const at = (
      type: string,
      offset: number,
      length: number,
      user?: object,
    ) => ({
      type,
      offset,
      length,
      ...(user ? { user } : {}),
    });
    tg.say({ text: "hi @A_Bot", entities: [at("mention", 3, 6)] });
    tg.say({ text: "/go@a_bot now", entities: [at("bot_command", 0, 9)] });
    tg.say({
      caption: "Bob, see",
      caption_entities: [
        at("text_mention", 0, 3, { id: 9, first_name: "Bob" }),
      ],
    });
    tg.say({
      text: "hi @other_bot /go",
      entities: [at("mention", 3, 10), at("bot_command", 14, 3)],
    });
    await until(async () => (await view()).length === 4, "four");
    await say("ok");
    tg.say({
      text: "yes",
      reply_to_message: {
        message_id: tg.state.sent[0]?.id,
        from: { id: 4242, is_bot: true },
      },
    });
    await until(async () => (await view()).length === 6, "the answer");
    expect((await view()).map((e) => e.mentions)).toEqual([
      ["me"],
      ["me"],
      ["telegram:9"],
      undefined,
      undefined,
      ["me"],
    ]);
  });

  test("a message, with who wrote it, when, and what it answers", async () => {
    const { view, say } = await setup();
    const seq = await say("which one?");
    tg.say({
      text: "this one",
      reply_to_message: {
        message_id: tg.state.sent[0]?.id,
        text: "which one?",
      },
    });
    await until(async () => (await view()).length === 2, "the answer");
    expect((await view())[1]).toMatchObject({
      author: { id: "telegram:7", kind: "person", name: "Ann Lee" },
      text: "[in reply to: which one?]\nthis one",
      at: new Date(1_790_000_000_000).toISOString(),
      replyTo: seq,
      via: "telegram",
    });
  });

  test("only from whom it is told to; another bot is an agent, and the bot's own is never taken", async () => {
    const { texts, inbox, given } = await setup({
      from: ["7", "5151", "4242"],
    });
    tg.say({ text: "from a stranger", chat: { id: 7 } }, 8);
    tg.say("from itself", { id: 4242, is_bot: true, first_name: "Bot" });
    tg.say(
      { text: "from another bot", chat: { id: 7 } },
      {
        id: 5151,
        is_bot: true,
        first_name: "Other",
      },
    );
    tg.say("from Ann");
    await until(async () => (await texts()).length > 1, "two messages");
    expect(await texts()).toEqual(["from another bot", "from Ann"]);
    const entries = await inbox.history("s", { limit: 5 });
    expect(entries.map((e) => e.author.id)).toEqual([
      "telegram:5151",
      "telegram:7",
    ]);
    expect(given.map((g) => g.author.kind)).toEqual(["agent", "person"]);
    // One bot is polled by one: with two, the first to ask takes the update.
    for (const x of open.splice(0)) await x.close();
    const anyone = await setup({ id: "open", from: "anyone" });
    tg.say({ text: "from a stranger", chat: { id: 7 } }, 8);
    await until(async () => (await anyone.texts()).length > 0, "a stranger");
  });

  test("an edit changes what was said", async () => {
    const { view, texts } = await setup();
    const id = tg.say("tomorow");
    await until(async () => (await texts()).length === 1, "it");
    tg.edited(id, { text: "tomorrow" });
    // A place that moves is not said again and again.
    tg.edited(id, { location: {} });
    tg.edited(999, { text: "of something never seen" });
    tg.say("ok?");
    await until(async () => (await texts()).includes("ok?"), "the next");
    expect(await texts()).toEqual(["tomorrow", "ok?"]);
    expect((await view())[0]?.edited).toBe(true);
  });

  test("a forum topic is a thread, and is answered there; a thread of answers is none", async () => {
    const bridge = make();
    const h = await home(bridge, { chat: "7", thread: "55" });
    open.push(h.run());
    tg.say({ text: "in", message_thread_id: 55, is_topic_message: true });
    tg.say({ text: "elsewhere", message_thread_id: 55 });
    await until(async () => tg.state.updates.length === 0, "both");
    expect(await h.texts()).toEqual(["in"]);
    await h.say("out");
    expect(tg.state.sent[0]?.thread).toBe(55);
  });

  test("files are handed over lazily, by a key that stays; the largest picture is taken", async () => {
    const seen: InboundFile[] = [];
    const { view } = await setup({
      files: {
        async save(f) {
          seen.push(f);
          if (f.kind === "voice") return null;
          const bytes = await f.bytes();
          return { name: f.name ?? "image", uri: f.key, size: bytes.length };
        },
      },
    });
    tg.state.files.set("big", JPEG);
    tg.state.files.set("doc", new Uint8Array(9));
    const id = tg.say({
      caption: "look",
      photo: [
        { file_id: "small", width: 10, height: 10 },
        { file_id: "big", width: 90, height: 90 },
      ],
    });
    tg.say({
      document: { file_id: "doc", file_name: "a.pdf", mime_type: "x/pdf" },
      // The same thing, said again in the shape of an animation.
      animation: { file_id: "doc" },
    });
    tg.say({ voice: { file_id: "v" } });
    await until(async () => (await view()).length === 3, "three");
    const [photo, doc, voice] = await view();
    const key = `telegram:4242:7:${id}:0`;
    expect(photo).toMatchObject({
      text: "look",
      attachments: [{ uri: key, size: 6 }],
    });
    expect(doc).toMatchObject({ text: "", attachments: [{ name: "a.pdf" }] });
    expect(voice?.text).toBe("[voice: files of this kind are not taken here]");
    expect(seen[0]).toMatchObject({
      key,
      kind: "image",
      mediaType: "image/jpeg",
      from: "telegram:7",
      chat: "7",
    });
  });

  test("a file that cannot be taken leaves a word; so does what is no text", async () => {
    const problems: unknown[] = [];
    const { texts } = await setup({
      maxFileBytes: 4,
      onError: (e) => problems.push(e),
      files: {
        save: async (f) => ({ name: "x", uri: String(await f.bytes()) }),
      },
    });
    tg.state.files.set("long", new Uint8Array(5));
    tg.say({ document: { file_id: "long", file_name: "l", file_size: 5 } });
    // Its size is not said: found out while reading.
    tg.say({ document: { file_id: "long", file_name: "l" } });
    // What the server has no way to give a bot.
    tg.say({ video: { file_id: "missing" } });
    tg.state.fail.push({ method: "getFile", status: 500 });
    tg.say({ sticker: { emoji: "🙂" } });
    tg.say({ location: {} });
    // Nothing anyone said.
    tg.say({ pinned_message: {} });
    tg.say("end");
    await until(async () => (await texts()).includes("end"), "all");
    expect(await texts()).toEqual([
      '[file "l": it is too large to take]',
      '[file "l": it could not be fetched]',
      "[video: it is too large to take]",
      "[sticker 🙂]",
      "[a message of a kind that is not taken here]",
      "end",
    ]);
    expect(problems).toHaveLength(1);
  });

  test("the texts are the host's", async () => {
    const { texts } = await setup({
      text: { quote: () => null, sticker: () => "S" },
    });
    tg.say({ text: "yes", reply_to_message: { message_id: 1, text: "?" } });
    tg.say({ sticker: {} });
    await until(async () => (await texts()).length === 2, "both");
    expect(await texts()).toEqual(["yes", "S"]);
  });

  test("what the inbox did not take comes again, and nothing after it is skipped", async () => {
    let broken = true;
    const h = await home(make(), CHAT, (text) => broken && text === "two");
    for (const x of ["one", "two", "three"]) tg.say(x);
    open.push(h.run());
    await until(() => h.errors.length > 1, "it was tried again");
    expect(await h.texts()).toEqual(["one"]);
    broken = false;
    await until(async () => (await h.texts()).length === 3, "all");
    expect(await h.texts()).toEqual(["one", "two", "three"]);
  });

  test("a restart goes on from the place kept; an old place, or another bot's, is not used", async () => {
    const h = await setup({}, false);
    const first = h.run();
    tg.say("one");
    await until(async () => (await h.texts()).length === 1, "one");
    await first.close();
    const { offset } = h.place.get("place") as { offset: number };
    expect(offset).toBe(101);
    tg.state.offsets = [];
    const again = h.run(make());
    await until(() => tg.state.offsets.length > 0, "a poll");
    await again.close();
    expect(tg.state.offsets[0]).toBe(101);

    for (const place of [
      { bot: "4242", offset: 900, at: Date.now() - 2 * 86_400_000 },
      { bot: "1", offset: 900, at: Date.now() },
    ]) {
      h.place.set("place", place);
      tg.state.offsets = [];
      const other = h.run(make());
      await until(() => tg.state.offsets.length > 0, "a poll");
      await other.close();
      expect(tg.state.offsets[0]).toBeUndefined();
    }
  });

  test("the place is let go of once Telegram was told", async () => {
    const { texts, place } = await setup({ pollSeconds: 0 });
    tg.say("one");
    await until(async () => (await texts()).length === 1, "one");
    await until(() => !place.has("place"), "it is gone");
    expect(tg.state.updates).toEqual([]);
    tg.state.nextUpdate = 5;
    tg.say("after a quiet week");
    await until(async () => (await texts()).length === 2, "a lower id");
  });
});

describe("the account", () => {
  test("whose token it is", async () => {
    expect(await telegramBot(TOKEN, { baseUrl: tg.url })).toEqual({
      id: "4242",
      username: "a_bot",
      name: "Bot",
    });
    await expect(telegramBot("1:other", { baseUrl: tg.url })).rejects.toThrow(
      /^disconnected: /,
    );
    await expect(telegramBot("nonsense")).rejects.toThrow(
      "not a Telegram bot token",
    );
  });

  test("a refused token is told once and not asked with again; another one goes on at once", async () => {
    const heard: string[] = [];
    tg.state.token = "4242:new";
    const { bridge, texts, errors, say, delivery } = await setup({
      onSession: (s, problem) => heard.push(problem ? `${s} ${problem}` : s),
    });
    await until(() => bridge.session === "expired", "expired");
    await new Promise((r) => setTimeout(r, 40));
    expect(errors).toHaveLength(1);
    expect(await delivery(await say("hello?"))).toMatchObject({
      state: "failed",
      reason: expect.stringMatching(/^disconnected: /),
    });
    // The token is in no error.
    expect(`${errors} ${heard}`).not.toContain("secret-token");
    bridge.use("4242:new");
    tg.say("back");
    await until(async () => (await texts()).includes("back"), "back");
    expect(bridge.session).toBe("open");
    expect(heard.map((h) => h.split(" ")[0])).toEqual([
      "expired",
      "trying",
      "open",
    ]);
  });

  test("how it stands is said: connected at once though nobody writes, down when refused, idle without a token", async () => {
    const bridge = make({ pollSeconds: 30 });
    const h = await home(bridge, CHAT);
    const running = h.run();
    open.push(running);
    const state = () => running.links()[0]?.state;
    await until(() => state() === "connected", "connected");
    tg.state.token = "4242:new";
    bridge.use("4242:newer");
    await until(() => running.links()[0]?.failures === 1, "refused");
    // It waits by itself now: down all the while, and until when is known.
    await until(
      () => (running.links()[0]?.retryAt ?? 0) > Date.now() + 60_000,
      "held",
    );
    expect(running.links()[0]).toMatchObject({
      state: "down",
      error: expect.stringMatching(/^disconnected: /),
    });
    bridge.use(null);
    await until(() => state() === "idle", "idle");
    expect(running.links()[0]).not.toHaveProperty("error");
    bridge.use("4242:new");
    await until(() => state() === "connected", "connected again");
  });

  test("without a token it waits for one", async () => {
    const { bridge, texts, say, delivery } = await setup({ token: null });
    expect(bridge.session).toBe("none");
    expect((await delivery(await say("x")))?.reason).toMatch(/^disconnected: /);
    tg.say("hi");
    bridge.use(TOKEN);
    await until(async () => (await texts()).includes("hi"), "hi");
    // Another bot's token, while a poll waits: that poll is dropped.
    tg.state.token = "5:x";
    bridge.use("5:x");
    tg.say("to the other");
    await until(async () => (await texts()).includes("to the other"), "it");
  });

  test("asked for patience, it has some", async () => {
    tg.state.fail.push({ method: "getUpdates", status: 429, retry_after: 1 });
    const { errors, texts } = await setup();
    tg.say("hi");
    await until(() => errors.length === 1, "told");
    await new Promise((r) => setTimeout(r, 100));
    expect(tg.state.polls).toBe(0);
    await until(async () => (await texts()).length === 1, "later");
  });

  test("a gateway's answer, empty or a page, is told by its status", async () => {
    for (const body of ["", "<html>Bad Gateway</html>"]) {
      const bridge = make({
        fetch: async () => new Response(body, { status: 502 }),
      });
      const e = await bridge
        .send(CHAT, { text: "x" }, { key: "k" })
        .catch(String);
      expect(e).toContain("HTTP 502 and no JSON");
    }
  });

  test("errors never show the token, also when the server cannot be reached", async () => {
    const bridge = make({
      fetch: (r) => Promise.reject(new Error(`no route to ${r.url}`)),
    });
    const e = await bridge
      .send(CHAT, { text: "x" }, { key: "k" })
      .catch(String);
    expect(e).toContain("bot<token>/sendMessage");
    expect(e).not.toContain("secret-token");
  });
});

describe("out", () => {
  const sent = () =>
    tg.state.sent.map((m) => m.text ?? `${m.method}: ${m.caption ?? ""}`);

  test("plain text, unless the host formats it; an answer points at what it answers", async () => {
    const { say, view } = await setup();
    const id = tg.say("?");
    await until(async () => (await view()).length === 1, "it");
    await say("# Yes\n- **one** [docs](https://a.b/c)", { replyTo: 1 });
    expect(tg.state.sent[0]).toMatchObject({
      text: "Yes\n• one docs (https://a.b/c)",
      answers: id,
    });
    // Nothing would be left of it.
    await say("---");
    const raw = make({ format: (t) => t });
    await raw.send(CHAT, { text: "**b**" }, { key: "k" });
    expect(sent().slice(1)).toEqual(["---", "**b**"]);
  });

  test("a file goes with its text under it, a picture as one; more follow", async () => {
    const files: Record<string, Uint8Array> = {
      "mem:a": JPEG,
      "mem:b": new Uint8Array(3),
    };
    const { say, view, change } = await setup({
      files: {
        open: async (a) => {
          const bytes = files[a.uri];
          if (!bytes) throw new Error("no such file");
          return { bytes };
        },
      },
    });
    const attachments = [
      { name: "a.jpg", uri: "mem:a" },
      { name: "b.bin", uri: "mem:b" },
      { name: "c.bin", uri: "mem:none" },
    ];
    const seq = await say("here", { attachments });
    expect(sent()).toEqual([
      "sendPhoto: here",
      "sendDocument: ",
      "[c.bin: this file could not be sent]",
    ]);
    expect(tg.state.sent[0]?.file).toMatchObject({
      field: "photo",
      name: "a.jpg",
      type: "image/jpeg",
      bytes: JPEG,
    });
    // An answer to any of them is one to the entry.
    tg.say({
      text: "nice",
      reply_to_message: { message_id: tg.state.sent[1]?.id },
    });
    await until(async () => (await view()).length === 2, "the answer");
    expect((await view())[1]?.replyTo).toBe(seq);
    await change(seq, "edit", "here they are");
    expect(sent()[0]).toBe("sendPhoto: here they are");
    // Taken back, all of it goes, after a restart too.
    await change(seq, "retract");
    expect(tg.state.deleted).toEqual(tg.state.sent.map((m) => m.id));
  });

  test("what was sent together: a stored part that is not what it should be is left out", async () => {
    const bridge = make({ files: { open: async () => ({ bytes: JPEG }) } });
    const h = await home(bridge, CHAT);
    const now = Date.now();
    h.place.set(
      "together",
      JSON.parse(
        `{"__proto__":{"ids":[1],"at":${now}},"a":null,"b":{"ids":"1","at":${now}},"c":{"ids":["1"]},"d:7":{"ids":["7","8"],"at":${now}}}`,
      ),
    );
    open.push(h.run());
    const attachments = [
      { name: "a", uri: "u" },
      { name: "b", uri: "v" },
    ];
    await until(async () => {
      await h.say("x", { attachments });
      return Object.keys(h.place.get("together") as object).includes("d:7");
    }, "it to be stored again");
    const kept = h.place.get("together") as object;
    expect(Object.keys(kept)).not.toContain("a");
    expect(Object.keys(kept)).not.toContain("b");
    expect(Object.keys(kept)).not.toContain("c");
    expect(Object.hasOwn(kept, "__proto__")).toBe(false);
    expect(Object.keys(kept).length).toBeGreaterThan(1);
  });

  test("text too long for a caption goes before its file", async () => {
    const { say } = await setup({
      files: { open: async () => ({ bytes: JPEG }) },
    });
    const long = "a".repeat(1025);
    await say(long, { attachments: [{ name: "a", uri: "u" }] });
    expect(sent()).toEqual([long, "sendPhoto: "]);
  });

  test("a picture Telegram will not show goes as a document; one it will not have leaves a word", async () => {
    const { say } = await setup({
      files: { open: async () => ({ bytes: JPEG }) },
    });
    const attachments = [{ name: "a.jpg", uri: "u" }];
    const refuse = (method: string) =>
      tg.state.fail.push({
        method,
        status: 400,
        description: "Bad Request: PHOTO_INVALID_DIMENSIONS",
      });
    refuse("sendPhoto");
    await say("one", { attachments });
    refuse("sendPhoto");
    refuse("sendDocument");
    await say("two", { attachments });
    expect(sent()).toEqual([
      "sendDocument: one",
      "two\n\n[a.jpg: this file could not be sent]",
    ]);
  });

  test("tried again, a message of several goes on where it stopped", async () => {
    const { bridge } = await setup({
      files: { open: async () => ({ bytes: new Uint8Array(3) }) },
    });
    const part = {
      text: "here",
      attachments: [
        { name: "a", uri: "a" },
        { name: "b", uri: "b" },
      ],
    };
    const send = () => bridge.send(CHAT, part, { key: "k" });
    await Promise.all([send(), send()]);
    expect(tg.state.sent).toHaveLength(2);
    tg.state.sent = [];
    tg.state.fail.push(
      { method: "sendDocument", status: 502, after: true },
      { method: "sendDocument", status: 429, retry_after: 3 },
    );
    const again = () => bridge.send(CHAT, part, { key: "k2" });
    for (const status of [502, 429])
      expect(await again().catch((e) => e.message)).toContain(`${status}`);
    const { externalId } = await again();
    // The first was given up on after it arrived: nothing tells the bot, and it is there twice.
    const names = tg.state.sent.map((m) => m.file?.name);
    expect(names).toEqual(["a", "a", "b"]);
    expect(externalId).toBe(String(tg.state.sent[1]?.id));
  });

  test("whom it may not write to first is said so, for good", async () => {
    const { say, delivery } = await setup();
    tg.state.fail.push({
      method: "sendMessage",
      status: 403,
      description: "Forbidden: bot was blocked by the user",
    });
    expect(await delivery(await say("hi"))).toMatchObject({
      state: "failed",
      reason: expect.stringMatching(/^window_closed: .*blocked/),
    });
    tg.state.fail.push({
      method: "sendMessage",
      status: 429,
      retry_after: 9,
      description: "Too Many Requests",
    });
    expect(
      await make()
        .send(CHAT, { text: "x" }, { key: "y" })
        .catch((e) => e),
    ).toMatchObject({
      code: "unavailable",
      retryable: true,
      retryAfterMs: 9_000,
    });
  });

  test("another bot is opened by its @username or id; a person, a group or nobody is not", async () => {
    const bridge = make();
    expect(await bridge.open?.("@Other_Bot")).toEqual({ chat: "5151" });
    expect(await bridge.open?.("other_bot")).toEqual({ chat: "5151" });
    expect(await bridge.open?.("5151")).toEqual({ chat: "5151" });
    tg.state.chats.push({ id: -100, type: "group", title: "Family" });
    expect(await bridge.open?.("-100").catch((e) => e.message)).toMatch(
      /^refused: that is a group/,
    );
    expect(await bridge.open?.("@nobody_here").catch((e) => e.code)).toBe(
      "window_closed",
    );
    expect(await bridge.open?.("not a name!").catch((e) => e.code)).toBe(
      "refused",
    );
  });

  test("whose chat an @username is, for a host", async () => {
    expect(
      await telegramPeer(TOKEN, "@other_bot", { baseUrl: tg.url }),
    ).toEqual({ id: "5151", username: "other_bot", name: "Other" });
    expect(
      await telegramPeer(TOKEN, "@nobody_here", { baseUrl: tg.url }).catch(
        (e) => e.code,
      ),
    ).toBe("window_closed");
  });

  test("a bot that has not turned bot-to-bot on is said so, for good", async () => {
    const { say, delivery } = await setup();
    tg.state.fail.push({
      method: "sendMessage",
      status: 400,
      description: "Bad Request: USER_BOT_TO_BOT_DISABLED",
    });
    expect(await delivery(await say("hi"))).toMatchObject({
      state: "failed",
      reason: expect.stringMatching(
        /^refused: both bots must turn on Bot-to-Bot Communication Mode/,
      ),
    });
    tg.state.fail.push({
      method: "sendMessage",
      status: 403,
      description: "Forbidden: bot can't send messages to bots",
    });
    expect(
      await make()
        .send(CHAT, { text: "x" }, { key: "y" })
        .catch((e) => e.message),
    ).toMatch(/^refused: both bots/);
  });

  test("an edit of several messages: fewer, the same again, more than fit", async () => {
    const { bridge } = await setup();
    const a = await bridge.send(CHAT, { text: "a" }, { key: "1" });
    const b = await bridge.send(CHAT, { text: "b" }, { key: "2" });
    const ids = [a.externalId, b.externalId];
    await bridge.edit?.(CHAT, ids, [
      { text: "x" },
      { text: "y" },
      { text: "z" },
    ]);
    expect(sent()).toEqual(["x", "y\n\nz"]);
    await bridge.edit?.(CHAT, ids, [{ text: "x" }]);
    await bridge.edit?.(CHAT, ids, [{ text: "x" }]);
    expect(tg.state.deleted).toEqual([Number(b.externalId)]);
    const long = { text: "a".repeat(3_000) };
    await expect(
      bridge.edit?.(CHAT, [a.externalId], [long, long]),
    ).rejects.toThrow(/^refused: /);
    expect(sent()[0]).toBe("x");
  });

  test("typing", async () => {
    const { bridge } = await setup();
    expect(bridge.typingMs).toBe(5_000);
    await bridge.typing?.({ chat: "7", thread: "5" });
    expect(tg.state.actions).toEqual([
      { chat_id: "7", message_thread_id: 5, action: "typing" },
    ]);
  });

  test("without `open` it takes no attachments", () => {
    expect(make().limits).toEqual({ maxChars: 4_096, attachments: false });
  });
});
