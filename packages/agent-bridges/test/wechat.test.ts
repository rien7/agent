import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { bridgeContract } from "@rien7/agent-inbox/testkit";
import {
  decrypt,
  encrypt,
  type IlinkItem,
  parseAesKey,
} from "../src/wechat/ilink.ts";
import {
  type WechatBridgeOptions,
  type WechatLoginOptions,
  type WechatLoginStatus,
  wechatBridge,
  wechatLogin,
} from "../src/wechat/index.ts";
import { home, until } from "./fakes/home.ts";
import { ACCOUNT, fakeWechat, OWNER } from "./fakes/wechat.ts";

const CHAT = { chat: OWNER };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 1, 2]);
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const unhex = (s: string) => new Uint8Array(Buffer.from(s, "hex"));

let wx: ReturnType<typeof fakeWechat>;
const open: { close(): unknown }[] = [];
beforeEach(() => {
  wx = fakeWechat();
});
afterEach(async () => {
  for (const x of open.splice(0)) await x.close();
  wx.close();
});

const make = (o: Partial<WechatBridgeOptions> = {}) =>
  wechatBridge({
    account: wx.account,
    cdnUrl: wx.cdn,
    emptyPollGapMs: 1,
    ...o,
  });

/** A connected bridge, and a stream with its chat. */
async function setup(
  o: Partial<WechatBridgeOptions> = {},
  refuses?: (text: string) => boolean,
) {
  const bridge = make(o);
  const h = await home(bridge, CHAT, refuses);
  open.push(h.run());
  return { bridge, ...h };
}

/** The same, after they wrote: from then on they can be written to. */
async function greeted(o: Partial<WechatBridgeOptions> = {}) {
  const h = await setup(o);
  wx.say("hi");
  await until(async () => (await h.texts()).length === 1, "hi");
  return h;
}

describe("the bridge contract", () => {
  bridgeContract(test, async () => {
    const bridge = make();
    // They wrote before: without that nothing can be sent.
    const h = await home(bridge, CHAT);
    const run = h.run();
    wx.say("hi");
    await until(() => h.place.has("place"), "hi");
    await run.close();
    wx.state.inbox = [];
    return {
      bridge,
      target: CHAT,
      other: {
        say: async (text) => {
          wx.say(text);
        },
      },
    };
  });
});

describe("in", () => {
  test("a message, with who wrote it and when; not the bot's own, nor anyone else's", async () => {
    const { view } = await setup();
    const at = Date.now() - 60_000;
    wx.say("mine", { message_type: 2 });
    wx.say("a stranger's", { from_user_id: "bob@im.wechat" });
    wx.say("hello", { create_time_ms: at });
    await until(async () => (await view()).length > 0, "it");
    expect(await view()).toMatchObject([
      {
        author: { id: `wechat:${OWNER}`, kind: "person" },
        text: "hello",
        at: new Date(at).toISOString(),
        via: "wechat",
      },
    ]);
    expect(wx.state.base[0]).toEqual({
      channel_version: "2.4.8",
      bot_agent: "agent",
    });
  });

  test("quotes, voice as WeChat wrote it down, and what is not taken", async () => {
    const { texts } = await setup();
    wx.say([
      {
        type: 1,
        text_item: { text: "this" },
        ref_msg: { message_item: { text_item: { text: "which?" } } },
      },
    ]);
    wx.say([{ type: 3, voice_item: { text: "on my way" } }]);
    wx.say([{ type: 3, voice_item: {} }]);
    wx.say([{ type: 9 }]);
    wx.say([{ type: 5, video_item: {} }]);
    await until(async () => (await texts()).length === 5, "all");
    expect(await texts()).toEqual([
      "[in reply to: which?]\nthis",
      "[voice message] on my way",
      "[voice message, not written down]",
      "[a message of a kind that is not taken here]",
      "[video: files of this kind are not taken here]",
    ]);
  });

  test("pictures and files are fetched and decrypted; one that fails leaves a word", async () => {
    const key = unhex("00112233445566778899aabbccddeeff");
    const other = Buffer.from(hex(key)).toString("base64");
    wx.state.cdn.set("pic", encrypt(PNG, key));
    wx.state.cdn.set("doc", encrypt(new Uint8Array(20), key));
    const problems: unknown[] = [];
    const { view } = await setup({
      maxFileBytes: 20,
      onError: (e) => problems.push(e),
      files: {
        save: async (f) => ({
          name: f.name ?? f.kind,
          uri: f.key,
          size: (await f.bytes()).length,
        }),
      },
    });
    const file = (len: number, media: object): IlinkItem => ({
      type: 4,
      file_item: { file_name: "a.txt", len: `${len}`, media },
    });
    const id = wx.say([
      {
        type: 2,
        image_item: {
          aeskey: hex(key),
          media: { encrypt_query_param: "pic", aes_key: "nonsense" },
        },
      },
      file(20, {
        full_url: `${wx.cdn}/download?encrypted_query_param=doc`,
        aes_key: other,
      }),
      { type: 1, text_item: { text: "both" } },
    ]);
    wx.say([file(21, { encrypt_query_param: "doc", aes_key: other })]);
    wx.say([file(1, { encrypt_query_param: "none", aes_key: other })]);
    await until(async () => (await view()).length === 3, "all");
    expect(await view()).toMatchObject([
      {
        text: "both",
        attachments: [
          { name: "image", uri: `wechat:bot-1:${id}:0`, size: PNG.length },
          { name: "a.txt", uri: `wechat:bot-1:${id}:1`, size: 20 },
        ],
      },
      { text: '[file "a.txt": it is too large to take]' },
      { text: '[file "a.txt": it could not be fetched]' },
    ]);
    expect(problems).toHaveLength(1);
  });

  test("what the inbox did not take comes again with what came with it, each once", async () => {
    let broken = true;
    const { texts, errors, place } = await setup(
      {},
      (text) => broken && text === "two",
    );
    wx.say("one");
    wx.say("two");
    await until(() => errors.length > 1, "tried again");
    expect(await texts()).toEqual(["one"]);
    expect(place.has("place")).toBe(false);
    broken = false;
    await until(async () => (await texts()).length === 2, "both");
    expect(await texts()).toEqual(["one", "two"]);
  });

  test("the cursor is kept, for this person on this bot", async () => {
    const h = await home(make(), CHAT);
    const first = h.run();
    wx.say("one");
    await until(() => h.place.has("place"), "one");
    await first.close();
    for (const [account, cursor] of [
      [wx.account, "c1"],
      [{ ...wx.account, ownerUserId: "bob@im.wechat" }, ""],
    ] as const) {
      wx.state.cursors = [];
      const again = h.run(make({ account }));
      await until(() => wx.state.cursors.length > 0, "a poll");
      await again.close();
      expect(wx.state.cursors[0]).toBe(cursor);
    }
  });
});

describe("the sign-in", () => {
  test("when it no longer holds it is told once and not asked with again; signed in anew it goes on", async () => {
    const heard: string[] = [];
    const { bridge, texts, errors, say, delivery } = await setup({
      onSession: (s) => heard.push(s),
    });
    wx.say("one");
    await until(async () => (await texts()).length === 1, "one");
    wx.state.token = "wx-token-2";
    wx.wake();
    await until(() => bridge.session === "expired", "expired");
    const polls = wx.state.cursors.length;
    await new Promise((r) => setTimeout(r, 40));
    expect(wx.state.cursors.length).toBe(polls);
    expect(errors).toHaveLength(1);
    expect(await delivery(await say("hello?"))).toMatchObject({
      state: "failed",
      reason: expect.stringMatching(/^disconnected: /),
    });
    wx.say("two");
    bridge.use({ ...wx.account, token: "wx-token-2" });
    await until(async () => (await texts()).includes("two"), "two");
    expect(heard).toEqual(["open", "expired", "trying", "open"]);
    await say("here");
    expect(wx.state.sent.at(-1)?.item.text_item?.text).toBe("here");
  });

  test("another person on the same bot gets nothing meant for the one before", async () => {
    const { bridge, say, delivery } = await greeted();
    bridge.use({ ...wx.account, ownerUserId: "bob@im.wechat" });
    expect((await delivery(await say("for Ann")))?.reason).toMatch(
      /^disconnected: another person/,
    );
    // And what came with Ann's message is not used for Bob's.
    await expect(
      bridge.send({ chat: "bob@im.wechat" }, { text: "x" }, { key: "k" }),
    ).rejects.toThrow(/^window_closed: /);
    expect(wx.state.sent).toEqual([]);
  });

  test("nobody signed in", async () => {
    const { bridge, say, delivery } = await setup({ account: null });
    expect(bridge.session).toBe("none");
    expect((await delivery(await say("x")))?.reason).toMatch(/^disconnected: /);
  });
});

describe("out", () => {
  test("an answer, with what came with their last message; kept over a restart", async () => {
    const { bridge, say, place, secret } = await greeted();
    await say("**hello**");
    expect(wx.state.sent).toEqual([
      {
        to: OWNER,
        clientId: expect.stringMatching(/^[0-9a-f]{32}$/),
        context: "ctx-1",
        item: { type: 1, text_item: { text: "hello" } },
      },
    ]);
    expect(bridge.edit).toBeUndefined();
    expect(bridge.retract).toBeUndefined();

    const restarted = make();
    // Its storage comes with the connection: until then it may be tried again.
    expect(
      await restarted.send(CHAT, { text: "x" }, { key: "k" }).catch((e) => e),
    ).toMatchObject({ retryable: true });
    const h = await home(restarted, CHAT);
    for (const [k, v] of place) h.place.set(k, v);
    for (const [k, v] of secret) h.secret.set(k, v);
    open.push(h.run());
    await h.say("again");
    expect(wx.state.sent.at(-1)?.context).toBe("ctx-1");
  });

  test("the token is in the place for secrets only; without one, in memory only", async () => {
    const { place, secret } = await greeted();
    expect(JSON.stringify([...secret])).toContain("ctx-1");
    expect(JSON.stringify([...place])).not.toContain("ctx-1");

    const bridge = make();
    const h = await home(bridge, CHAT);
    const run = h.run(bridge, null);
    wx.say("hi");
    await until(async () => (await h.texts()).length === 1, "hi");
    await h.say("an answer");
    const { context } = wx.state.sent.at(-1) as { context: string };
    expect(JSON.stringify([...h.place])).not.toContain(context);
    await run.close();
    // After a restart they have to write first.
    const restarted = make();
    open.push(h.run(restarted, null));
    const why = () =>
      restarted.send(CHAT, { text: "x" }, { key: "k" }).then(
        () => "sent",
        (e) => String(e.message),
      );
    await until(async () => !/^unavailable/.test(await why()), "a connection");
    expect(await why()).toMatch(/^window_closed: /);
  });

  test("what an earlier version kept in `kv` moves to the secrets, or is used from memory; it is in `kv` no more", async () => {
    const old = {
      of: `${wx.account.botId}\n${wx.account.ownerUserId}`,
      token: "ctx-old",
      at: Date.now(),
    };
    for (const secrets of [undefined, null]) {
      const bridge = make();
      const h = await home(bridge, CHAT);
      h.place.set("context", old);
      open.push(h.run(bridge, secrets));
      await until(() => !h.place.has("context"), "it to be gone");
      expect(h.secret.get("context")).toEqual(
        secrets === null ? undefined : old,
      );
      await h.say("again");
      expect(wx.state.sent.at(-1)?.context).toBe("ctx-old");
    }
  });

  test("a place for secrets that fails costs no message, and is told of", async () => {
    const errors: unknown[] = [];
    const bridge = make({ onError: (e) => errors.push(e) });
    const h = await home(bridge, CHAT);
    const down = async () => {
      throw new Error("the keychain is locked");
    };
    h.place.set("context", { of: "x", token: "ctx-old", at: 1 });
    open.push(h.run(bridge, { get: down, set: down }));
    wx.say("hi");
    await until(async () => (await h.texts()).length === 1, "hi");
    await h.say("an answer");
    expect(wx.state.sent).toHaveLength(1);
    expect(String(errors[0])).toContain("the keychain is locked");
    // Not moved, so not dropped either: the next connection tries again.
    expect(h.place.has("context")).toBe(true);
  });

  test("not before they wrote, and not long after", async () => {
    const { say, delivery, texts } = await setup({ windowMs: 60_000 });
    expect(await delivery(await say("first"))).toMatchObject({
      state: "failed",
      reason: expect.stringMatching(/^window_closed: /),
    });
    wx.say("long ago", { create_time_ms: Date.now() - 61_000 });
    await until(async () => (await texts()).includes("long ago"), "it");
    expect((await delivery(await say("too late")))?.reason).toMatch(
      /^window_closed: /,
    );
    wx.say("now");
    await until(async () => (await texts()).includes("now"), "it");
    expect((await delivery(await say("in time")))?.state).toBe("done");
  });

  test("tried again it is the same message to WeChat", async () => {
    const { bridge } = await greeted();
    wx.state.fail.push({ path: "sendmessage", ret: -2 });
    const send = () => bridge.send(CHAT, { text: "x" }, { key: "k" });
    const e = await send().catch((e) => e);
    expect(e).toMatchObject({ code: "unavailable", retryable: true });
    const { externalId } = await send();
    expect(wx.state.sent.map((m) => m.clientId)).toEqual([externalId]);
    // Also by a process that knows nothing of the first.
    const h = await greeted();
    await h.bridge.send(CHAT, { text: "x" }, { key: "k" });
    expect(wx.state.sent[1]?.clientId).toBe(externalId);
  });

  test("text first, then pictures and files, encrypted; what cannot go leaves a word", async () => {
    const files: Record<string, Uint8Array> = {
      pic: PNG,
      doc: new Uint8Array(5),
    };
    const { say } = await greeted({
      files: {
        open: async (a) => {
          const bytes = files[a.uri];
          if (!bytes) throw new Error("no such file");
          return { bytes, mediaType: "text/plain" };
        },
      },
    });
    await say("look", {
      attachments: [
        { name: "p.png", uri: "pic" },
        { name: "d.txt", uri: "doc" },
        { name: "gone", uri: "none" },
      ],
    });
    const [words, pic, doc, note] = wx.state.sent.map((m) => m.item);
    expect(words?.text_item?.text).toBe("look");
    expect(note?.text_item?.text).toBe("[gone: this file could not be sent]");
    expect(new Set(wx.state.sent.map((m) => m.clientId)).size).toBe(4);
    for (const [media, bytes] of [
      [pic?.image_item?.media, PNG],
      [doc?.file_item?.media, files.doc],
    ] as const)
      expect(
        decrypt(
          wx.state.cdn.get(media?.encrypt_query_param ?? "") as Uint8Array,
          parseAesKey(media?.aes_key ?? ""),
        ),
      ).toEqual(new Uint8Array(bytes as Uint8Array));
    expect(pic?.image_item?.mid_size).toBe(16);
    expect(doc?.file_item).toMatchObject({ file_name: "d.txt", len: "5" });
    expect(wx.state.uploads.map((u) => u.media_type)).toEqual([1, 3]);

    wx.state.uploadStatus = 403;
    await say("", { attachments: [{ name: "p.png", uri: "pic" }] });
    expect(wx.state.sent.at(-1)?.item.text_item?.text).toBe(
      "[p.png: this file could not be sent]",
    );
  });

  test("typing, until something is sent or nobody says so any more", async () => {
    const { bridge, say } = await greeted({ typingMs: 30 });
    expect(bridge.typingMs).toBe(30);
    const states = () => wx.state.typing.map((t) => t.status);
    await bridge.typing?.(CHAT);
    await bridge.typing?.(CHAT);
    expect(wx.state.tickets).toBe(1);
    await say("done");
    await until(() => states().length === 3, "off");
    await bridge.typing?.(CHAT);
    await until(() => states().length === 5, "off by itself");
    expect(states()).toEqual([1, 1, 2, 1, 2]);
    // A ticket that was refused is not used again.
    wx.state.fail.push({ path: "sendtyping", ret: -1 });
    await expect(bridge.typing?.(CHAT)).rejects.toThrow();
    await until(() => wx.state.fail.length === 0, "refused");
    await bridge.typing?.(CHAT);
    expect(wx.state.typing.at(-1)?.ticket).toBe("t2");
  });
});

describe("signing in with a QR code", () => {
  const login = async (
    qr: Record<string, unknown>[],
    o: Partial<WechatLoginOptions> = {},
  ) => {
    wx.state.qr = qr;
    const seen: WechatLoginStatus[] = [];
    const l = await wechatLogin({
      baseUrl: wx.url,
      gapMs: 1,
      onStatus: (s) => seen.push(s),
      ...o,
    });
    return { login: l, seen, states: () => seen.map((s) => s.state) };
  };
  const confirmed = {
    status: "confirmed",
    bot_token: ACCOUNT.token,
    ilink_bot_id: ACCOUNT.botId,
    ilink_user_id: OWNER,
  };

  test("scanned, confirmed: the account, ready for the bridge", async () => {
    const { login: l, states } = await login([
      { status: "wait" },
      { status: "scaned" },
      { ...confirmed, baseurl: wx.url },
    ]);
    expect(l.status).toMatchObject({
      state: "waiting",
      qr: "https://wechat.test/scan/qr-1",
      code: null,
      problem: null,
    });
    expect(await l.done).toEqual(wx.account);
    expect(states()).toEqual(["scanned", "confirmed"]);
  });

  test("the number on their phone is asked for, sent at once, and may be wrong", async () => {
    const ask = { status: "need_verifycode", hold: true };
    const { login: l } = await login([{ status: "scaned" }, ask]);
    await until(() => l.status.code === "needed", "asked for");
    l.enter(" 12 ");
    expect(l.status.code).toBeNull();
    await until(() => l.status.code === "wrong", "wrong");
    await until(() => wx.state.asked.at(-1)?.code === null, "asked again");
    await new Promise((r) => setTimeout(r, 20));
    expect(l.status.code).toBe("wrong");
    wx.state.qr = [confirmed];
    l.enter("34");
    expect(await l.done).toMatchObject({ botId: "bot-1", baseUrl: wx.url });
    expect(wx.state.asked.map((a) => a.code).filter(Boolean)).toEqual([
      "12",
      "34",
    ]);
  });

  test("a number is not lost with an answer that did not come", async () => {
    let down = false;
    const { login: l } = await login([{ status: "need_verifycode" }], {
      fetch: (r) => (down ? Promise.reject(new Error("down")) : fetch(r)),
    });
    await until(() => l.status.code === "needed", "asked for");
    down = true;
    l.enter("56");
    await new Promise((r) => setTimeout(r, 20));
    wx.state.asked = [];
    wx.state.qr = [confirmed];
    down = false;
    expect(await l.done).not.toBeNull();
    expect(wx.state.asked[0]?.code).toBe("56");
  });

  test("how it comes to nothing", async () => {
    for (const [status, state, problem] of [
      ["expired", "expired", null],
      ["verify_code_blocked", "expired", "code_blocked"],
      ["binded_redirect", "failed", "bound_elsewhere"],
      ["confirmed", "failed", "no_account"],
    ] as const) {
      const { login: l } = await login([{ status }]);
      expect(await l.done).toBeNull();
      expect(l.status).toMatchObject({ state, problem });
      l.enter("1");
      expect(l.status.state).toBe(state);
    }
    const { login: l } = await login([{ status: "wait", hold: true }]);
    l.cancel();
    expect(await l.done).toBeNull();
    expect(l.status.state).toBe("cancelled");
    wx.state.fail.push({ path: "get_bot_qrcode", status: 500 });
    await expect(wechatLogin({ baseUrl: wx.url })).rejects.toThrow(
      /^unavailable: /,
    );
  });

  test("an account on another server is asked for there; a token is sent only over https", async () => {
    const there = (r: Request) => {
      const u = new URL(r.url);
      const headers = new Headers(r.headers);
      headers.set("x-was-for", u.host);
      return fetch(`${wx.url}${u.pathname}${u.search}`, {
        method: r.method,
        headers,
        ...(r.method === "POST" ? { body: "{}" } : {}),
      });
    };
    const { login: l } = await login(
      [
        { status: "scaned_but_redirect", redirect_host: "evil.test/x?" },
        { status: "scaned_but_redirect", redirect_host: "b.wechat.test" },
        { ...confirmed, baseurl: "http://plain.test" },
      ],
      { fetch: there, baseUrl: "https://a.wechat.test" },
    );
    expect((await l.done)?.baseUrl).toBe("https://a.wechat.test");
    expect(wx.state.asked.map((a) => a.host)).toEqual([
      "a.wechat.test",
      "a.wechat.test",
      "b.wechat.test",
    ]);
  });
});

test("the CDN's cipher: FIPS-197, and what the official client makes of the same", () => {
  expect(
    hex(
      encrypt(
        unhex("00112233445566778899aabbccddeeff"),
        unhex("000102030405060708090a0b0c0d0e0f"),
      ),
    ).slice(0, 32),
  ).toBe("69c4e0d86a7b0430d8cdb78070b4c55a");
  const key = unhex("00112233445566778899aabbccddeeff");
  for (const [plain, sealed] of [
    ["", "00657ea140655a44782747705d422fad"],
    ["hello wechat", "72f71a102d316b6569f9ebbeada9910d"],
    [
      "0123456789abcdef",
      "aebdd39b144089d5e31cacd35b7a113a00657ea140655a44782747705d422fad",
    ],
  ] as const) {
    const bytes = new TextEncoder().encode(plain);
    expect(hex(encrypt(bytes, key))).toBe(sealed);
    expect(decrypt(unhex(sealed), key)).toEqual(bytes);
  }
  expect(parseAesKey("ABEiM0RVZneImaq7zN3u/w==")).toEqual(key);
  expect(parseAesKey(Buffer.from(hex(key)).toString("base64"))).toEqual(key);
  expect(() => parseAesKey("eA==")).toThrow();
});
