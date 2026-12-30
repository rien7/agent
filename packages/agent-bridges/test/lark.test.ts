import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { bridgeContract } from "@rien7/agent-inbox/testkit";
import { decodeFrame, encodeFrame } from "../src/lark/frame.ts";
import {
  type LarkBridgeOptions,
  larkBot,
  larkBridge,
} from "../src/lark/index.ts";
import type { InboundFile } from "../src/messenger/index.ts";
import { home, until } from "./fakes/home.ts";
import { APP, fakeLark } from "./fakes/lark.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
const CHAT = { chat: "ou_ann" };

let lk: ReturnType<typeof fakeLark>;
const open: { close(): unknown }[] = [];
beforeEach(() => {
  lk = fakeLark();
});
afterEach(async () => {
  for (const x of open.splice(0)) await x.close();
  lk.close();
});

const make = (o: Partial<LarkBridgeOptions> = {}) =>
  larkBridge({
    account: APP,
    from: ["ou_ann"],
    baseUrl: lk.url,
    emptyPollGapMs: 1,
    ...o,
  });

/** A bridge, a stream with its chat, and connected unless said. */
async function setup(
  o: Partial<LarkBridgeOptions> = {},
  connect = true,
  target: { chat: string; thread?: string } = CHAT,
) {
  const bridge = make(o);
  const h = await home(bridge, target);
  if (connect) {
    open.push(h.run());
    await until(() => lk.open() === 1, "connected");
  }
  return { bridge, ...h };
}

describe("the frames", () => {
  test("go there and back as they were, ids past 2^53 too", () => {
    const f = {
      seqId: 18_446_744_073_709_551_615n,
      logId: 9_007_199_254_740_993n,
      service: -3,
      method: 1,
      headers: [
        ["type", "event"],
        ["名", "值"],
      ] as [string, string][],
      payload: new Uint8Array([0, 1, 255]),
      logIdNew: "x",
    };
    expect(decodeFrame(encodeFrame(f))).toEqual(f);
    expect(() => decodeFrame(new Uint8Array([0x0a, 9]))).toThrow("too soon");
  });
});

describe("the bridge contract", () => {
  bridgeContract(test, () => ({
    bridge: make(),
    target: CHAT,
    other: {
      say: async (text) => {
        // The contract connects by itself: what is said waits for it.
        await until(() => lk.open() > 0, "a connection");
        lk.say(text);
      },
    },
  }));
});

describe("in", () => {
  test("a message, with who wrote it and when; it is answered once taken", async () => {
    const { view } = await setup();
    const id = lk.say("hello");
    await until(async () => (await view()).length === 1, "it");
    expect((await view())[0]).toMatchObject({
      author: { id: "lark:ou_ann", kind: "person", name: "Ann Lee" },
      text: "hello",
      at: new Date(1_790_000_000_000).toISOString(),
      via: "lark",
    });
    await until(() => lk.state.acks.length === 1, "the answer");
    expect(lk.state.acks[0]?.code).toBe(200);
    expect(id).toMatch(/^om_/);
  });

  test("only from whom it is told to, never from bots; a name it may not see is none", async () => {
    lk.state.names.clear();
    const { view, texts } = await setup();
    lk.say("from a stranger", { from: "ou_x" });
    lk.say("from a bot", { senderType: "app" });
    lk.say("from Ann");
    await until(async () => (await view()).length === 1, "one");
    expect(await texts()).toEqual(["from Ann"]);
    expect((await view())[0]?.author).toEqual({
      id: "lark:ou_ann",
      kind: "person",
    });
    // Each was answered, also what was not taken.
    await until(() => lk.state.acks.length === 3, "all answered");
  });

  test("in a group, whom a message @s is mentioned, and the bot is who the bridge speaks for", async () => {
    const { view } = await setup({}, true, { chat: "oc_g" });
    const bot = { key: "@_user_1", name: "Bot", id: { open_id: "ou_bot" } };
    const bob = { key: "@_user_2", name: "Bob", id: { open_id: "ou_bob" } };
    lk.say("@_user_1 @_user_2 look", { group: "oc_g", mentions: [bot, bob] });
    lk.say("@_user_2 not you", { group: "oc_g", mentions: [bob] });
    lk.say("among us", { group: "oc_g" });
    await until(async () => (await view()).length === 3, "all three");
    expect((await view()).map((e) => e.mentions)).toEqual([
      ["lark:ou_bob", "me"],
      ["lark:ou_bob"],
      undefined,
    ]);
    // Who the bot is was asked once.
    expect(lk.state.botAsked).toBe(1);
  });

  test("a group's name is the stream's title, once it has none; a group whose name it may not read is not asked again at once", async () => {
    const { inbox } = await setup({}, true, { chat: "oc_g" });
    lk.say("hello", { group: "oc_g" });
    lk.say("again", { group: "oc_g" });
    lk.say("over there", { group: "oc_other" });
    lk.say("and again", { group: "oc_other" });
    lk.say("alone");
    await until(
      async () => (await inbox.history("s", { limit: 5 })).length === 2,
      "both",
    );
    await until(() => lk.state.acks.length === 5, "all taken");
    expect((await inbox.stream("s"))?.title).toBe("Team");
    expect(lk.state.chatsAsked).toBe(2);
  });

  test("the bot added to a group is an event from who added it, once, with the group's name; one by a stranger the bridge does not take is not", async () => {
    const { inbox, given } = await setup({ from: ["ou_ann"] }, true, {
      chat: "oc_new",
    });
    lk.push("im.chat.member.bot.added_v1", {
      chat_id: "oc_new",
      operator_id: { open_id: "ou_eve" },
      name: "New",
    });
    lk.push("im.chat.member.bot.added_v1", {
      chat_id: "oc_new",
      operator_id: { open_id: "ou_ann" },
      external: false,
      name: "New",
    });
    await until(() => lk.state.acks.length === 2, "both taken");
    const [e, ...more] = await inbox.history("s", { limit: 5 });
    expect(more).toEqual([]);
    expect(e).toMatchObject({
      kind: "event",
      author: { id: "lark:ou_ann" },
      text: "[added you to this chat]",
    });
    expect(given.map((g) => [g.kind, g.added, g.chatName])).toEqual([
      ["event", true, "New"],
    ]);
    expect((await inbox.stream("s"))?.title).toBe("New");
  });

  test("a group is its chat, a topic its thread; mentions read as names; an answer quotes and points at what it answers", async () => {
    const group = { chat: "oc_g" };
    const bridge = make();
    const h = await home(bridge, group);
    open.push(h.run());
    await until(() => lk.open() === 1, "connected");
    const seq = await h.say("which one?");
    const ours = lk.state.sent[0]?.id as string;
    lk.say("@_user_1 this one", {
      group: "oc_g",
      parent: ours,
      root: ours,
      mentions: [{ key: "@_user_1", name: "Bot", id: { open_id: "ou_bot" } }],
    });
    await until(async () => (await h.view()).length === 2, "the answer");
    expect((await h.view())[1]).toMatchObject({
      text: "[in reply to: which one?]\n@Bot this one",
      replyTo: seq,
    });
    expect(lk.state.sent[0]).toMatchObject({ chat: "oc_g" });
  });

  test("a topic is one conversation from its first message on, and what is said there goes into it", async () => {
    // The first message of the next topic is om_1: its stream waits for it.
    const topic = { chat: "oc_g", thread: "om_1" };
    const { say, texts } = await setup({}, true, topic);
    const first = lk.say("a new topic", { group: "oc_g", thread: "omt_1" });
    expect(first).toBe("om_1");
    lk.say("more in it", {
      group: "oc_g",
      thread: "omt_1",
      root: first,
      parent: first,
    });
    await until(async () => (await texts()).length === 2, "both");
    expect(await texts()).toEqual(["a new topic", "more in it"]);
    await say("answered there");
    expect(lk.state.sent[0]).toMatchObject({
      answers: first,
      inThread: true,
      text: "answered there",
    });
  });

  test("files are handed over lazily, by a key that stays; a post reads as text", async () => {
    lk.state.files.set("img_in", PNG);
    lk.state.files.set("file_in", new Uint8Array([1, 2]));
    const offered: InboundFile[] = [];
    const { view } = await setup({
      files: {
        save: async (f) => {
          offered.push(f);
          const bytes = await f.bytes();
          return {
            name: f.name ?? f.kind,
            uri: `mem:${f.key}`,
            size: bytes.length,
          };
        },
      },
    });
    lk.say({ type: "image", content: { image_key: "img_in" } });
    lk.say({
      type: "file",
      content: { file_key: "file_in", file_name: "a.pdf" },
    });
    lk.say({
      type: "post",
      content: {
        title: "Plan",
        content: [
          [
            { tag: "text", text: "see " },
            { tag: "a", text: "docs", href: "https://a.b/c" },
          ],
          [{ tag: "img", image_key: "img_in" }],
        ],
      },
    });
    await until(async () => (await view()).length === 3, "three");
    const v = await view();
    expect(v[0]?.attachments).toEqual([
      {
        name: "image",
        uri: expect.stringMatching(/^mem:lark:cli_/),
        size: PNG.length,
      },
    ]);
    expect(v[1]?.attachments?.[0]).toMatchObject({ name: "a.pdf", size: 2 });
    expect(v[2]).toMatchObject({
      text: "Plan\nsee docs (https://a.b/c)",
      attachments: [{ name: "image" }],
    });
    expect(offered.map((f) => [f.kind, f.from, f.chat])).toEqual([
      ["image", "lark:ou_ann", "ou_ann"],
      ["file", "lark:ou_ann", "ou_ann"],
      ["image", "lark:ou_ann", "ou_ann"],
    ]);
  });

  test("a file that cannot be taken leaves a word; so does what is no text", async () => {
    const { texts } = await setup({ files: { save: async () => null } });
    lk.say({ type: "audio", content: { file_key: "f", duration: 2000 } });
    lk.say({ type: "sticker", content: { file_key: "s" } });
    lk.say({ type: "share_chat", content: { chat_id: "oc_x" } });
    await until(async () => (await texts()).length === 3, "three");
    expect(await texts()).toEqual([
      "[voice: files of this kind are not taken here]",
      "[sticker]",
      "[a message of a kind that is not taken here]",
    ]);
  });

  test("an event in parts is put together", async () => {
    const { texts } = await setup();
    lk.say("a long one", { parts: 3 });
    await until(async () => (await texts()).length === 1, "it");
    expect(await texts()).toEqual(["a long one"]);
  });

  test("what the inbox did not take is answered so, and the connection begins again", async () => {
    let refuse = true;
    const bridge = make();
    const h = await home(bridge, CHAT, (t) => refuse && t === "later");
    open.push(h.run());
    await until(() => lk.open() === 1, "connected");
    lk.say("later");
    await until(() => lk.state.acks.some((a) => a.code === 500), "refused");
    await until(() => lk.state.connections === 2, "again");
    refuse = false;
    // The platform sends it again.
    lk.again();
    await until(async () => (await h.texts()).includes("later"), "taken");
  });

  test("read receipts move what the other side has seen", async () => {
    const { say, view, inbox } = await setup();
    lk.say("hi");
    await until(async () => (await view()).length === 1, "a member");
    const seq = await say("one");
    lk.push("im.message.message_read_v1", {
      reader: { reader_id: { open_id: "ou_ann" } },
      message_id_list: [lk.state.sent[0]?.id],
    });
    const seen = async () => (await inbox.cursor("lark:ou_ann", "s")).seen;
    await until(async () => (await seen()) === seq, "seen");
  });

  test("the platform's ping is kept to", async () => {
    lk.state.pingSeconds = 0.05;
    await setup();
    await until(() => lk.state.pings >= 3, "pings");
  });

  test("a connection that ends is begun again", async () => {
    const { texts } = await setup();
    lk.drop();
    await until(() => lk.state.connections === 2 && lk.open() === 1, "again");
    lk.say("still here");
    await until(async () => (await texts()).includes("still here"), "it");
  });
});

describe("the account", () => {
  test("whose bot it is", async () => {
    expect(await larkBot(APP, { baseUrl: lk.url })).toEqual({
      id: "ou_bot",
      name: "Bot",
    });
    await expect(
      larkBot({ ...APP, appSecret: "no" }, { baseUrl: lk.url }),
    ).rejects.toThrow(/^disconnected: .*10014/);
  });

  test("a refused secret is told once and not asked with again; another one goes on at once", async () => {
    const heard: string[] = [];
    lk.state.secret = "new";
    const h = await setup({ onSession: (s) => heard.push(s) }, false);
    const { bridge, say, delivery } = h;
    open.push(h.run());
    await until(() => bridge.session === "expired", "expired");
    expect(h.errors).toHaveLength(1);
    expect(await delivery(await say("hello?"))).toMatchObject({
      state: "failed",
      reason: expect.stringMatching(/^disconnected: /),
    });
    expect(`${h.errors} ${heard}`).not.toContain("app-secret");
    bridge.use({ ...APP, appSecret: "new" });
    await until(() => lk.open() === 1, "connected");
    lk.say("back");
    await until(async () => (await h.texts()).includes("back"), "back");
    expect(bridge.session).toBe("open");
    expect(heard).toEqual(["expired", "trying", "open"]);
  });

  test("how it stands is said: connected once open, idle without an app", async () => {
    const bridge = make();
    const h = await home(bridge, CHAT);
    const running = h.run();
    open.push(running);
    const state = () => running.links()[0]?.state;
    await until(() => state() === "connected", "connected");
    bridge.use(null);
    await until(() => state() === "idle" && lk.open() === 0, "idle");
    bridge.use(APP);
    await until(() => state() === "connected", "connected again");
  });

  test("an app without a long connection is told so", async () => {
    lk.state.endpointCode = 403;
    const { bridge, errors } = await setup({}, false).then(async (s) => {
      open.push(s.run());
      return s;
    });
    await until(() => bridge.session === "expired", "expired");
    expect(String(errors[0])).toMatch(/^MessengerError: disconnected: .*403/);
  });

  test("a token that ran out is asked for anew", async () => {
    const { bridge } = await setup({}, false);
    await bridge.send(CHAT, { text: "a" }, { key: "1" });
    lk.state.tokens.push("t-other");
    await bridge.send(CHAT, { text: "b" }, { key: "2" });
    expect(lk.state.tokens).toEqual(["t-1", "t-other", "t-3"]);
    expect(lk.state.sent.map((m) => m.text)).toEqual(["a", "b"]);
  });

  test("errors never show the secret, also when the platform cannot be reached", async () => {
    const bridge = make({
      fetch: (r) =>
        Promise.reject(new Error(`no route to ${r.url} with app-secret`)),
    });
    const e = await bridge
      .send(CHAT, { text: "x" }, { key: "k" })
      .catch(String);
    expect(e).toContain("unavailable: Feishu cannot be reached");
    expect(e).not.toContain("app-secret");
    const lark = larkBridge({
      account: { ...APP, region: "lark" },
      from: "anyone",
      fetch: async () => new Response("", { status: 502 }),
    });
    expect(
      await lark.send(CHAT, { text: "x" }, { key: "k" }).catch(String),
    ).toContain("Lark answered the app's token with HTTP 502 and no JSON");
  });
});

describe("out", () => {
  const sent = () => lk.state.sent.map((m) => m.text ?? m.type);

  test("Markdown to a person by open_id, to a group by chat_id; once for each key", async () => {
    const { bridge, say } = await setup({}, false);
    await say("# Yes\n- **one** [docs](https://a.b/c)");
    await bridge.send({ chat: "oc_g" }, { text: "all" }, { key: "k" });
    await bridge.send({ chat: "oc_g" }, { text: "all" }, { key: "k" });
    expect(sent()).toEqual(["# Yes\n- **one** [docs](https://a.b/c)", "all"]);
    expect(lk.state.sent.map((m) => [m.type, m.chat])).toEqual([
      ["post", "ou_ann"],
      ["post", "oc_g"],
    ]);
    // Another process, the same part: the platform knows it by its uuid.
    await make().send({ chat: "oc_g" }, { text: "all" }, { key: "k" });
    expect(lk.state.sent).toHaveLength(2);
    // Without Markdown: text, as it is shown.
    await make({ markdown: false }).send(
      CHAT,
      { text: "# Yes\n- **one** [docs](https://a.b/c)" },
      { key: "plain" },
    );
    expect(lk.state.sent[2]).toMatchObject({
      type: "text",
      text: "Yes\n• one docs (https://a.b/c)",
    });
  });

  test("@name of one who wrote in the chat mentions them, not in code; a link to nowhere is its text", async () => {
    const { bridge, view } = await setup({}, true, { chat: "oc_g" });
    lk.say("hi", { group: "oc_g" });
    await until(async () => (await view()).length === 1, "Ann");
    const words =
      "@Ann Lee see [the plan](file:///x.md) ![chart](https://a.b/c.png) `@Ann Lee` @Bob";
    await bridge.send({ chat: "oc_g" }, { text: words }, { key: "1" });
    await bridge.send(
      { chat: "oc_g" },
      { text: "@Ann Lee", actions: [{ id: "ok", label: "OK" }] },
      { key: "2" },
    );
    expect(sent()).toEqual([
      '<at user_id="ou_ann">Ann Lee</at> see the plan [chart](https://a.b/c.png) `@Ann Lee` @Bob',
      "<at id=ou_ann></at>",
    ]);
  });

  test("an answer, and what goes to a topic, is a reply there", async () => {
    const { bridge } = await setup({}, false);
    const a = await bridge.send(CHAT, { text: "a" }, { key: "1" });
    await bridge.send(CHAT, { text: "b", replyTo: a.externalId }, { key: "2" });
    await bridge.send(
      { chat: "oc_g", thread: a.externalId },
      { text: "c" },
      { key: "3" },
    );
    expect(lk.state.sent.slice(1)).toMatchObject([
      { answers: a.externalId, text: "b" },
      { answers: a.externalId, inThread: true, text: "c" },
    ]);
  });

  test("text first, then each file, a picture as one; taken back, all of it goes", async () => {
    const files: Record<string, Uint8Array> = {
      "mem:a": PNG,
      "mem:b": new Uint8Array(3),
    };
    const { say, change, view } = await setup({
      files: {
        open: async (a) => {
          const bytes = files[a.uri];
          if (!bytes) throw new Error("no such file");
          return { bytes };
        },
      },
    });
    const seq = await say("here", {
      attachments: [
        { name: "a.png", uri: "mem:a" },
        { name: "b.bin", uri: "mem:b" },
        { name: "c.bin", uri: "mem:none" },
      ],
    });
    expect(sent()).toEqual([
      "here",
      "image",
      "file",
      "[c.bin: this file could not be sent]",
    ]);
    expect(lk.state.uploads).toMatchObject([
      { kind: "image", name: "a.png", type: "image/png" },
      { kind: "file", name: "b.bin" },
    ]);
    // An answer to any of them is one to the entry.
    lk.say("nice", { parent: lk.state.sent[2]?.id as string });
    await until(async () => (await view()).length === 2, "the answer");
    expect((await view())[1]?.replyTo).toBe(seq);
    await change(seq, "edit", "here they are");
    expect(lk.state.edited).toEqual([
      { id: lk.state.sent[0]?.id as string, text: "here they are" },
    ]);
    await change(seq, "retract");
    expect(lk.state.deleted).toEqual(lk.state.sent.map((m) => m.id));
  });

  test("an edit of several messages: fewer, more than fit; what is gone already is no trouble", async () => {
    const { bridge } = await setup({}, false);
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
    expect(lk.state.deleted).toEqual([b.externalId]);
    const long = { text: "a".repeat(6_000) };
    await expect(
      bridge.edit?.(CHAT, [a.externalId], [long, long]),
    ).rejects.toThrow(/^refused: /);
  });

  test("why a send failed", async () => {
    const { bridge } = await setup({}, false);
    lk.state.fail.push({
      what: /^POST \/open-apis\/im\/v1\/messages$/,
      status: 400,
      code: 230013,
      msg: "Bot has NO availability to this user.",
    });
    expect(
      await bridge.send(CHAT, { text: "x" }, { key: "a" }).catch((e) => e),
    ).toMatchObject({ code: "refused", retryable: false });
    lk.state.fail.push({
      what: /^POST \/open-apis\/im\/v1\/messages$/,
      status: 429,
      code: 99991400,
      msg: "too many",
    });
    expect(
      await bridge.send(CHAT, { text: "x" }, { key: "b" }).catch((e) => e),
    ).toMatchObject({ code: "unavailable", retryable: true });
  });

  test("without `open` it takes no attachments", () => {
    const b = make();
    expect(b.limits).toEqual({ maxChars: 6_000, attachments: false });
    expect(b.typingMs).toBe(5_000);
  });

  test("a message with buttons is a card; a press is a reply with its label, once; an edit keeps them or takes them away", async () => {
    const { bridge, view } = await setup();
    const actions = [
      { id: "yes", label: "Yes" },
      { id: "no", label: "No" },
    ];
    const { externalId: card } = await bridge.send(
      CHAT,
      { text: "May I?", actions },
      { key: "1" },
    );
    expect(lk.state.sent[0]).toMatchObject({
      type: "interactive",
      text: "May I?",
      buttons: [
        { label: "Yes", action: "yes" },
        { label: "No", action: "no" },
      ],
    });
    lk.press(card, "no");
    lk.press(card, "no");
    lk.press(card, "maybe");
    lk.press(card, "yes", "ou_stranger");
    await until(() => lk.state.acks.length === 4, "all answered");
    expect((await view()).map((e) => [e.author.id, e.text])).toEqual([
      ["lark:ou_ann", "No"],
    ]);
    await bridge.edit?.(CHAT, [card], [{ text: "May I? Asked again" }]);
    await bridge.edit?.(CHAT, [card], [{ text: "May I? No", actions: [] }]);
    expect(lk.state.patched).toEqual([
      {
        id: card,
        text: "May I? Asked again",
        buttons: [
          { label: "Yes", action: "yes" },
          { label: "No", action: "no" },
        ],
      },
      { id: card, text: "May I? No", buttons: [] },
    ]);
    // Without buttons, a press of an old one is nothing.
    lk.press(card, "yes");
    await until(() => lk.state.acks.length === 5, "answered");
    expect(await view()).toHaveLength(1);
  });

  test("typing is a reaction on their last message, taken away once something is said", async () => {
    const { bridge, view } = await setup();
    await bridge.typing?.(CHAT);
    expect(lk.state.reactions).toEqual([]);
    const id = lk.say("hi");
    await until(async () => (await view()).length === 1, "it");
    await bridge.typing?.(CHAT);
    await bridge.typing?.(CHAT);
    expect(lk.state.reactions).toMatchObject([
      { message: id, emoji: "Typing" },
    ]);
    await bridge.send(CHAT, { text: "hello" }, { key: "1" });
    await until(() => lk.state.reactions.length === 0, "taken away");
    expect(lk.state.unreacted).toHaveLength(1);
    const quiet = make({ typingEmoji: null });
    await quiet.typing?.(CHAT);
    expect(lk.state.reactions).toEqual([]);
  });

  test("what they take back is taken back; what is not theirs to take is not", async () => {
    const { texts } = await setup();
    const id = lk.say("oops");
    lk.say("fine");
    await until(async () => (await texts()).length === 2, "both");
    lk.recall(id);
    lk.recall("om_unknown");
    await until(async () => (await texts())[0] === "(retracted)", "taken back");
    expect(await texts()).toEqual(["(retracted)", "fine"]);
  });

  test("a voice message is written down by the platform once the host made PCM of it; a long one is not", async () => {
    lk.state.files.set("f_voice", new Uint8Array([1, 2, 3]));
    lk.state.files.set("f_long", new Uint8Array([4]));
    const given: number[][] = [];
    const { texts } = await setup({
      transcribe: async (a) => {
        given.push([...a.bytes]);
        return new Uint8Array(320);
      },
    });
    lk.say({ type: "audio", content: { file_key: "f_voice", duration: 2000 } });
    lk.say({
      type: "audio",
      content: { file_key: "f_long", duration: 61_000 },
    });
    await until(async () => (await texts()).length === 2, "both");
    expect(await texts()).toEqual([
      "[voice message] words said",
      "[voice: files of this kind are not taken here]",
    ]);
    expect(given).toEqual([[1, 2, 3]]);
    expect(lk.state.heard).toEqual([
      {
        bytes: 320,
        format: "pcm",
        fileId: expect.stringMatching(/^[0-9a-f]{16}$/),
      },
    ]);
  });
});

describe("setup", () => {
  test("one link asks the console for all the bridge needs, in the page's own form", async () => {
    const { gunzipSync } = await import("node:zlib");
    const { larkNeeds, larkSetupUrl } = await import("../src/lark/index.ts");
    const url = new URL(larkSetupUrl(APP));
    expect(`${url.origin}${url.pathname}`).toBe(
      "https://open.feishu.cn/page/launcher",
    );
    expect(url.searchParams.get("clientID")).toBe(APP.appId);
    const addons = url.searchParams.get("addons") as string;
    expect(addons).toMatch(/^[\w-]+$/);
    expect(
      JSON.parse(gunzipSync(Buffer.from(addons, "base64url")).toString()),
    ).toEqual({
      scopes: { tenant: larkNeeds.scopes, user: [] },
      events: { items: { tenant: larkNeeds.events, user: [] } },
      callbacks: { items: ["card.action.trigger"] },
    });
    const some = new URL(
      larkSetupUrl(
        { ...APP, region: "lark" },
        { scopes: ["im:message:send_as_bot"] },
      ),
    );
    expect(some.origin).toBe("https://open.larksuite.com");
    expect(
      JSON.parse(
        gunzipSync(
          Buffer.from(some.searchParams.get("addons") as string, "base64url"),
        ).toString(),
      ),
    ).toEqual({
      scopes: { tenant: ["im:message:send_as_bot"], user: [] },
      events: { items: { tenant: [], user: [] } },
      callbacks: { items: [] },
    });
  });
});

describe("forwards", () => {
  const iso = (ms: number) => new Date(ms).toISOString();
  const T = 1_789_000_000_000;
  /** What the record is told of a forward, as data. */
  const asData = {
    text: {
      forwarded: (messages: unknown, more: number) =>
        JSON.stringify({ messages, more }),
    },
  };

  test("messages forwarded as one are what each said, by whom and when, with their files; a forward in it too", async () => {
    lk.state.files.set("img_fw", PNG);
    const { view } = await setup({
      ...asData,
      files: {
        save: async (f) => ({
          name: f.name ?? f.kind,
          uri: `mem:${f.key}`,
          size: (await f.bytes()).length,
        }),
      },
    });
    lk.forward([
      { id: "om_a", text: "the plan is ready", name: "Bob", at: T },
      {
        id: "om_e",
        type: "sticker",
        content: { file_key: "s" },
        name: "Bob",
        at: T + 180_000,
      },
      {
        id: "om_b",
        type: "image",
        content: { image_key: "img_fw" },
        name: "Bob",
        at: T + 60_000,
      },
      {
        id: "om_c",
        type: "merge_forward",
        content: { content: "Merged and Forwarded Message" },
        name: "Cy",
        at: T + 120_000,
      },
      {
        id: "om_d",
        text: "from before",
        name: "Dee",
        upper: "om_c",
        at: T - 60_000,
      },
    ]);
    await until(async () => (await view()).length === 1, "it");
    const v = (await view())[0];
    expect(JSON.parse(v?.text as string)).toEqual({
      more: 0,
      messages: [
        { name: "Bob", at: iso(T), text: "the plan is ready", kept: [] },
        { name: "Bob", at: iso(T + 60_000), text: "", kept: ["image"] },
        {
          name: "Cy",
          at: iso(T + 120_000),
          text: "",
          kept: [],
          forwarded: [
            { name: "Dee", at: iso(T - 60_000), text: "from before", kept: [] },
          ],
        },
        { name: "Bob", at: iso(T + 180_000), text: "[sticker]", kept: [] },
      ],
    });
    expect(v?.attachments).toEqual([
      {
        name: "image",
        uri: expect.stringMatching(/^mem:lark:cli_/),
        size: PNG.length,
      },
    ]);
  });

  test("a file in a forward that is not kept is a word in its message; past the most, the rest are counted; one that cannot be read says so", async () => {
    const { view } = await setup(asData);
    const many = Array.from({ length: 102 }, (_, i) => ({
      id: `om_m${i}`,
      text: `n${i}`,
      at: T + i,
    }));
    lk.forward([
      {
        id: "om_f",
        type: "file",
        content: { file_key: "f", file_name: "a.pdf" },
        at: T - 1,
      },
      ...many,
    ]);
    await until(async () => (await view()).length === 1, "it");
    const told = JSON.parse((await view())[0]?.text as string);
    expect(told.messages).toHaveLength(100);
    expect(told.more).toBe(3);
    expect(told.messages[0]).toEqual({
      name: null,
      at: iso(T - 1),
      text: '[file "a.pdf": files of this kind are not taken here]',
      kept: [],
    });
    lk.state.fail.push({
      what: /^GET \/open-apis\/im\/v1\/messages\/om_\d+$/,
      status: 400,
      code: 230027,
      msg: "Lack of necessary permissions",
    });
    lk.forward([{ id: "om_z", text: "hidden" }]);
    lk.forward([{ id: "om_y", text: "seen" }]);
    await until(async () => (await view()).length === 3, "both");
    expect(
      (await view()).slice(1).map((e) => JSON.parse(e.text)),
    ).toMatchObject([
      { messages: null, more: 0 },
      { messages: [{ text: "seen" }] },
    ]);
  });

  test("as written for a person: who and when, what each said under them", () => {
    const { messengerText } = require("../src/messenger/text.ts");
    expect(
      messengerText.forwarded(
        [
          { name: "Bob", at: null, text: "hi\nthere", kept: ["image"] },
          {
            name: null,
            at: null,
            text: "",
            kept: [],
            forwarded: [{ name: "Dee", at: null, text: "old", kept: [] }],
          },
        ],
        2,
      ),
    ).toBe(
      [
        "[forwarded messages]",
        "Bob:",
        "  hi",
        "  there",
        "  [image]",
        "someone:",
        "  [forwarded messages]",
        "  Dee:",
        "    old",
        "[2 more not shown]",
      ].join("\n"),
    );
    expect(messengerText.forwarded(null, 0)).toBe(
      "[forwarded messages, which could not be read]",
    );
  });
});
