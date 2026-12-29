import { describe, expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore,
  type Inbox,
  type InboxEvent,
  type Stream,
} from "@rien7/agent-inbox";
import {
  type Bridge,
  BridgeError,
  type BridgeKv,
  runBridges,
} from "@rien7/agent-inbox/bridges";
import { bridgeContract } from "@rien7/agent-inbox/testkit";
import {
  type Fetch,
  type ProtocolBridgeOptions,
  protocolBridge,
  type ServeBridgeOptions,
  serveBridge,
  type WireAbout,
} from "../src/protocol/index.ts";
import { frame, frames } from "../src/protocol/wire.ts";

const until = async (
  cond: () => boolean | Promise<boolean>,
  what: string,
  ms = 2_000,
) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 3));
  }
};

const URL_ = "http://there.test/a2a";
const SELF = { id: "there", kind: "agent" as const, name: "There" };
const PEER = { id: "here", kind: "agent" as const, name: "Here" };
const OTHER = { id: "other", kind: "agent" as const };
const PEERS: Record<string, typeof PEER | typeof OTHER> = {
  "token-here": PEER,
  "token-other": OTHER,
};
const CHAT: Stream = {
  id: "s",
  kind: "chat",
  members: [SELF, PEER],
  bindings: [{ bridge: "here", chat: "c1" }],
};

async function serving(o: Partial<ServeBridgeOptions> = {}) {
  const inbox = o.inbox ?? createInbox({ store: createMemoryStore() });
  await inbox.saveStream(CHAT);
  const served = serveBridge({
    self: SELF,
    peer: (token) => PEERS[token] ?? null,
    base: "/a2a",
    everyMs: 20,
    ...o,
    inbox,
  });
  const say = (text: string, stream = "s") =>
    inbox.append(stream, { author: "there", body: { text } }, { basis: null });
  const texts = async (stream = "s") =>
    (await inbox.history(stream, { limit: 50 })).map((e) =>
      e.retracted ? "(retracted)" : e.text,
    );
  const ask = (
    method: string,
    path: string,
    body?: unknown,
    token: string | null = "token-here",
  ) =>
    served.fetch(
      new Request(`${URL_}${path}`, {
        method,
        headers: token ? { authorization: `Bearer ${token}` } : {},
        ...(body === undefined
          ? {}
          : { body: typeof body === "string" ? body : JSON.stringify(body) }),
      }),
    );
  return { inbox, served, say, texts, ask };
}

const client = (
  served: { fetch: Fetch },
  o: Partial<ProtocolBridgeOptions> = {},
) =>
  protocolBridge({
    id: "there",
    url: URL_,
    token: "token-here",
    fetch: (r) => served.fetch(r),
    ...o,
  });

/** An inbox of our own, connected to what `bridge` reaches. */
async function home(bridge: Bridge, inbox?: Inbox) {
  const mine = inbox ?? createInbox({ store: createMemoryStore() });
  await mine.saveStream({
    id: "h",
    kind: "chat",
    members: [{ id: "me", kind: "agent" }],
    bindings: [{ bridge: bridge.id, chat: "c1" }],
  });
  const place = new Map<string, unknown>();
  const kv: BridgeKv = {
    get: async (k) => place.get(k),
    set: async (k, v) => void place.set(k, v),
  };
  const heard: InboxEvent[] = [];
  mine.on((e) => heard.push(e));
  const connect = () => {
    const ctrl = new AbortController();
    const ended = bridge.connect?.(
      mine.port(bridge.id, { kv }),
      ctrl.signal,
    ) as Promise<void>;
    ended.catch(() => undefined);
    return {
      ended,
      stop: async () => {
        ctrl.abort();
        await ended;
      },
    };
  };
  const texts = async () =>
    (await mine.history("h", { limit: 50 })).map((e) =>
      e.retracted ? "(retracted)" : e.text,
    );
  const say = async (text: string) => {
    await mine.append("h", { author: "me", body: { text } }, { basis: null });
    return mine.sync([bridge]);
  };
  return { inbox: mine, connect, texts, say, heard, place };
}

describe("the client over the handler keeps the bridge contract", () => {
  bridgeContract(test, async () => {
    const { inbox, served, say } = await serving({
      open: (from, to, { chat }) =>
        to === "someone"
          ? {
              id: `o:${chat}`,
              kind: "chat",
              members: [SELF, from],
              bindings: [],
            }
          : null,
    });
    return {
      bridge: await client(served),
      target: { chat: "c1" },
      peer: "someone",
      other: {
        say: async (text: string) => void (await say(text)),
        read: async (externalId: string) => {
          const e = await inbox.find({
            bridge: "here",
            chat: "c1",
            externalId,
          });
          await inbox.seen("there", "s", e?.seq ?? 0);
        },
        wasRead: async (externalId: string) => {
          const e = await inbox.find({
            bridge: "here",
            chat: "c1",
            externalId,
          });
          return (await inbox.cursor("here", "s")).seen >= (e?.seq ?? Infinity);
        },
        status: (state) => served.status("s", state),
      },
    };
  });
});

describe("the peer as a bridge on the serving side keeps it too", () => {
  bridgeContract(test, async () => {
    const { served } = await serving();
    return {
      bridge: served.bridge(PEER),
      target: { chat: "c1" },
      peer: "here",
    };
  });
});

describe("serveBridge", () => {
  test("says who it is and what it can do", async () => {
    const { ask } = await serving({ limits: { maxChars: 9 } });
    const said = await (await ask("GET", "/bridge")).json();
    expect(said).toEqual({
      protocol: 1,
      id: "there",
      kind: "agent",
      name: "There",
      limits: { maxChars: 9, attachments: true },
      can: { edit: true, retract: true, read: true, open: false, events: true },
    });
  });

  test("a known bearer is needed, for everything", async () => {
    const { ask, texts } = await serving();
    const m = { chat: "c1", key: "k", text: "hi" };
    for (const token of [null, "nobody"])
      for (const [method, path, body] of [
        ["GET", "/bridge"],
        ["POST", "/messages", m],
        ["PATCH", "/messages/k", m],
        ["DELETE", "/messages/k?chat=c1"],
        ["POST", "/chats", { peer: "x" }],
        ["GET", "/events"],
      ] as const)
        expect((await ask(method, path, body, token)).status).toBe(401);
    expect(await texts()).toEqual([]);
  });

  test("refuses what makes no sense, is too long or goes nowhere", async () => {
    const { ask, texts } = await serving({
      limits: { maxChars: 5, maxAttachments: 1 },
    });
    const m = { chat: "c1", key: "k", text: "hi" };
    const file = { name: "a", uri: "b" };
    for (const [status, body] of [
      [400, "{"],
      [400, []],
      [400, { ...m, chat: undefined }],
      [400, { ...m, key: "" }],
      [400, { ...m, key: "k".repeat(600) }],
      [400, { ...m, text: 1 }],
      [400, { ...m, attachments: [{ name: "a" }] }],
      [400, { ...m, actions: "x" }],
      [413, { ...m, text: "too long" }],
      [413, { ...m, attachments: [file, file] }],
      [404, { ...m, chat: "c2" }],
      [404, { ...m, thread: "t" }],
    ] as const)
      expect([(await ask("POST", "/messages", body)).status, body]).toEqual([
        status,
        body,
      ]);
    expect((await ask("GET", "/events?after=x")).status).toBe(400);
    expect((await ask("GET", "/else")).status).toBe(404);
    expect((await ask("POST", "/chats", { peer: "x" })).status).toBe(404);
    expect((await ask("PATCH", "/messages/%zz", m)).status).toBe(400);
    expect(await texts()).toEqual([]);
  });

  test("what a peer writes is written as the peer, once per key", async () => {
    const { ask, inbox } = await serving();
    const m = {
      chat: "c1",
      key: "k",
      text: "hi",
      author: { id: "there", kind: "person" },
      data: { secret: 1 },
      actions: [{ id: "y", label: "Yes", more: 1 }],
    };
    for (let i = 0; i < 2; i++)
      expect(await (await ask("POST", "/messages", m)).json()).toEqual({
        externalId: "k",
      });
    const all = await inbox.history("s", { limit: 9 });
    expect(all).toHaveLength(1);
    expect(all[0]?.author).toEqual(PEER);
    expect(all[0]?.data).toEqual({ actions: [{ id: "y", label: "Yes" }] });
    expect(
      (await ask("POST", "/messages", { ...m, text: "else" })).status,
    ).toBe(409);
  });

  test("the token settles who it is: the inbox's `identify` is not asked", async () => {
    const inbox = createInbox({
      store: createMemoryStore(),
      identify: () => ({ id: "stranger", kind: "agent" }),
    });
    const { ask } = await serving({ inbox });
    const m = { chat: "c1", key: "k", text: "hi" };
    await ask("POST", "/messages", m);
    expect(
      (await ask("PATCH", "/messages/k", { ...m, text: "ho" })).status,
    ).toBe(204);
    const [e] = await inbox.history("s", { limit: 5 });
    expect([e?.author.id, e?.text, e?.via]).toEqual(["here", "ho", "here"]);
  });

  test("the inbox's `deliver` says what a peer gets", async () => {
    const inbox = createInbox({
      store: createMemoryStore(),
      deliver: ({ entry, stream }) =>
        entry.body.data?.private ? [] : stream.bindings,
    });
    const { served } = await serving({ inbox });
    const h = await home(await client(served));
    const c = h.connect();
    const say = (text: string, kind: "message" | "event", data = {}) =>
      inbox.append(
        "s",
        { author: "there", kind, body: { text, data } },
        { basis: null },
      );
    await say("not for you", "message", { private: true });
    await say("built", "event");
    await say("hello", "message");
    await until(async () => (await h.texts()).length === 2, "both");
    expect(await h.texts()).toEqual(["built", "hello"]);
    await c.stop();
  });

  test("a peer is held to the chats it is a member of", async () => {
    const { ask, inbox, texts } = await serving();
    // Bound to a chat, but not (or no longer) a member.
    await inbox.saveStream({
      ...CHAT,
      id: "left",
      members: [SELF],
      bindings: [{ bridge: "here", chat: "c9" }],
    });
    await inbox.append("left", { author: "there", body: { text: "secret" } });
    const m = { chat: "c9", key: "k", text: "hi" };
    expect((await ask("POST", "/messages", m)).status).toBe(403);
    expect((await inbox.stream("left"))?.members).toEqual([SELF]);
    // Another peer's chat is not there for it.
    expect(
      (await ask("POST", "/messages", { ...m, chat: "c1" }, "token-other"))
        .status,
    ).toBe(404);
    expect(await texts()).toEqual([]);
    const h = await home(await client((await serving({ inbox })).served));
    const c = h.connect();
    await inbox.append("s", { author: "there", body: { text: "for all" } });
    await until(async () => (await h.texts()).length > 0, "a message");
    expect(await h.texts()).toEqual(["for all"]);
    await c.stop();
  });

  test("a message is changed by its sender only, and repeating it changes nothing", async () => {
    const { ask, inbox, say, texts, served } = await serving();
    await ask("POST", "/messages", { chat: "c1", key: "k", text: "one" });
    await say("mine");
    await inbox.sync([served.bridge(PEER)]);
    const [mine] = await inbox.refs("s", 2);
    const edit = { chat: "c1", text: "two" };
    const theirs = `/messages/${encodeURIComponent(mine?.externalId ?? "")}`;
    expect((await ask("PATCH", theirs, edit)).status).toBe(403);
    expect((await ask("DELETE", `${theirs}?chat=c1`)).status).toBe(403);
    expect((await ask("PATCH", "/messages/none", edit)).status).toBe(404);
    for (let i = 0; i < 2; i++)
      expect((await ask("PATCH", "/messages/k", edit)).status).toBe(204);
    expect(await texts()).toEqual(["two", "mine"]);
    expect((await inbox.stream("s"))?.seq).toBe(3);
    for (let i = 0; i < 2; i++)
      expect((await ask("DELETE", "/messages/k?chat=c1")).status).toBe(204);
    expect(await texts()).toEqual(["(retracted)", "mine"]);
    expect((await inbox.stream("s"))?.seq).toBe(4);
    expect((await ask("PATCH", "/messages/k", edit)).status).toBe(409);
  });

  test("a peer says what it read, of its own chats only, never back", async () => {
    const { inbox, ask, say, served } = await serving();
    await inbox.saveStream({
      id: "s2",
      kind: "chat",
      members: [SELF, PEER],
      bindings: [{ bridge: "here", chat: "c2" }],
    });
    await say("one");
    await say("two");
    await inbox.sync([served.bridge(PEER)]);
    const [one, two] = await Promise.all(
      [1, 2].map(async (n) => (await inbox.refs("s", n))[0]?.externalId),
    );
    const read = async (id: unknown, chat = "c1", token = "token-here") =>
      (
        await ask(
          "POST",
          `/messages/${encodeURIComponent(String(id))}/read`,
          { chat },
          token,
        )
      ).status;
    const seen = async () => (await inbox.cursor("here", "s")).seen;
    expect([await read(two, "c2"), await read("unknown")]).toEqual([404, 404]);
    expect(await read(two, "c1", "token-other")).toBe(404);
    expect(await seen()).toBe(0);
    expect([await read(two), await seen()]).toEqual([204, 2]);
    expect([await read(one), await seen()]).toEqual([204, 2]);
    expect((await ask("GET", `/messages/${two}/read`)).status).toBe(
      (await ask("GET", "/nowhere")).status,
    );
  });

  test("open: the host says with whom; the peer is in, and bound", async () => {
    const { ask, inbox } = await serving({
      open: (_from, to) =>
        to === "team"
          ? { id: "new", kind: "chat", members: [SELF], bindings: [] }
          : null,
    });
    expect((await ask("POST", "/chats", { peer: "no" })).status).toBe(404);
    const res = await ask("POST", "/chats", { peer: "team", title: "T" });
    expect(res.status).toBe(201);
    const { chat } = (await res.json()) as { chat: string };
    const st = await inbox.stream("new");
    expect(st?.members).toEqual([SELF, PEER]);
    expect(st?.bindings).toEqual([{ bridge: "here", chat }]);
  });

  test("a failure here says nothing of itself to the peer", async () => {
    const errors: unknown[] = [];
    const { ask } = await serving({
      open: () => {
        throw new Error("the password is x");
      },
      onError: (e) => errors.push(e),
    });
    const res = await ask("POST", "/chats", { peer: "x" });
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("password");
    expect(errors).toHaveLength(1);
  });

  test("a token taken back ends the event stream; close ends them all", async () => {
    let known = true;
    const { served } = await serving({ peer: () => (known ? PEER : null) });
    const h = await home(await client(served));
    const one = h.connect();
    await new Promise((r) => setTimeout(r, 10));
    known = false;
    await expect(one.ended).rejects.toThrow("ended");
    known = true;
    const two = h.connect();
    await new Promise((r) => setTimeout(r, 10));
    served.close();
    await expect(two.ended).rejects.toThrow("ended");
  });
});

describe("protocolBridge", () => {
  test("is connected once the event stream is open, before anything is said", async () => {
    const { served } = await serving();
    const inbox = createInbox({ store: createMemoryStore() });
    const running = runBridges({
      inbox,
      bridges: [await client(served)],
      kv: () => ({ get: async () => undefined, set: async () => {} }),
    });
    for (let i = 0; i < 400 && running.links()[0]?.state !== "connected"; i++)
      await new Promise((r) => setTimeout(r, 3));
    expect(running.links()).toMatchObject([
      { bridge: "there", state: "connected" },
    ]);
    await running.close();
  });

  test("messages, replies, edits and retractions, both ways", async () => {
    const { served, inbox, texts } = await serving();
    const bridge = await client(served);
    const h = await home(bridge);
    const c = h.connect();
    await h.say("question");
    await inbox.append(
      "s",
      {
        author: "there",
        replyTo: 1,
        body: { text: "answer", data: { actions: [{ id: "y", label: "Y" }] } },
      },
      { basis: null },
    );
    await until(async () => (await h.texts()).length === 2, "the answer");
    const got = (await h.inbox.history("h", { limit: 9 }))[1];
    expect(got?.replyTo).toBe(1);
    expect(got?.author).toEqual({ id: "there", kind: "agent", name: "There" });
    expect(got?.data).toEqual({ actions: [{ id: "y", label: "Y" }] });

    const change = async (
      inbox: Inbox,
      stream: string,
      author: string,
      kind: "edit" | "retract",
      target: number,
      text = "",
    ) =>
      inbox.append(
        stream,
        { author, kind, target, body: { text } },
        { basis: null },
      );
    await change(inbox, "s", "there", "edit", 2, "answer!");
    await until(async () => (await h.texts())[1] === "answer!", "the edit");
    await change(inbox, "s", "there", "retract", 2);
    await until(
      async () => (await h.texts())[1] === "(retracted)",
      "the retraction",
    );
    await change(h.inbox, "h", "me", "edit", 1, "question?");
    await h.inbox.sync([bridge]);
    expect((await texts())[0]).toBe("question?");
    await change(h.inbox, "h", "me", "retract", 1);
    await h.inbox.sync([bridge]);
    expect((await texts())[0]).toBe("(retracted)");
    await c.stop();
    // Nothing came back as an echo.
    expect((await h.inbox.stream("h"))?.seq).toBe(6);
    expect((await inbox.stream("s"))?.seq).toBe(6);
  });

  test("long entries go in parts; an edit to fewer takes the rest back", async () => {
    const { served, texts } = await serving({ limits: { maxChars: 10 } });
    const bridge = await client(served);
    const h = await home(bridge);
    await h.say("first one. second one.");
    const parts = await texts();
    expect(parts.length).toBeGreaterThan(1);
    await h.inbox.append(
      "h",
      { author: "me", kind: "edit", target: 1, body: { text: "short" } },
      { basis: null },
    );
    expect((await h.inbox.sync([bridge])).sent).toBe(1);
    expect(await texts()).toEqual([
      "short",
      ...parts.slice(1).map(() => "(retracted)"),
    ]);
  });

  test("the place is kept: what came while away comes once, in order", async () => {
    const { served, say } = await serving();
    const h = await home(await client(served));
    for (let i = 0; i < 230; i++) await say(`m${i}`);
    const one = h.connect();
    await until(async () => (await h.inbox.stream("h"))?.seq === 230, "all");
    await one.stop();
    await say("later");
    // A new bridge over the same place, as after a restart.
    const again = await home(await client(served), h.inbox);
    again.place.set("after", h.place.get("after"));
    const two = again.connect();
    await until(async () => (await h.inbox.stream("h"))?.seq === 231, "later");
    await two.stop();
    // Even from the start, nothing is taken twice.
    again.place.clear();
    const three = again.connect();
    await until(() => again.place.get("after") !== undefined, "a place");
    await until(() => Number(again.place.get("after")) >= 231, "the end");
    await three.stop();
    const all = await h.inbox.history("h", { limit: 300 });
    expect(all.map((e) => e.text)).toEqual([
      ...Array.from({ length: 230 }, (_, i) => `m${i}`),
      "later",
    ]);
  });

  test("events of the record are not messages, and move the place on", async () => {
    const { served, inbox } = await serving();
    const h = await home(await client(served));
    const c = h.connect();
    await inbox.append("s", {
      author: "there",
      kind: "event",
      body: { text: "internal" },
    });
    await until(() => h.place.get("after") === "1", "the place");
    expect(await h.texts()).toEqual([]);
    await c.stop();
  });

  test("what was wiped is not sent, and the place moves past it", async () => {
    const { served, inbox, say } = await serving();
    const h = await home(await client(served));
    let c = h.connect();
    await say("one");
    await until(() => h.place.get("after") === "1", "the place");
    await c.stop();
    await say("two");
    await say("three");
    // Someone else has them, and the host lets go of them.
    await inbox.sync([served.bridge(PEER)]);
    for (const seq of [1, 2, 3]) expect(await inbox.wipe("s", seq)).toBe(true);
    c = h.connect();
    await until(() => h.place.get("after") === "3", "the place");
    expect(await h.texts()).toEqual(["one"]);
    await say("four");
    await until(async () => (await h.texts()).length === 2, "the next");
    expect(await h.texts()).toEqual(["one", "four"]);
    await c.stop();
  });

  test("a wiped message is still that message: sent again, changed, taken back", async () => {
    const { inbox, ask, texts } = await serving();
    const m = { chat: "c1", key: "k", text: "at 5" };
    expect((await ask("POST", "/messages", m)).status).toBe(200);
    expect(await inbox.wipe("s", 1)).toBe(true);
    expect((await ask("POST", "/messages", m)).status).toBe(200);
    expect(
      (await ask("POST", "/messages", { ...m, text: "at 6" })).status,
    ).toBe(409);
    // What it said is not known, so no change is taken for none.
    const edit = {
      chat: "c1",
      text: "",
      attachments: [{ name: "a", uri: "b" }],
    };
    expect((await ask("PATCH", "/messages/k", edit)).status).toBe(204);
    expect((await inbox.stream("s"))?.seq).toBe(2);
    expect((await ask("PATCH", "/messages/k", edit)).status).toBe(204);
    expect((await inbox.stream("s"))?.seq).toBe(2);
    expect((await ask("DELETE", "/messages/k?chat=c1")).status).toBe(204);
    expect(await texts()).toEqual(["(retracted)"]);
  });

  test("a read there is a read here", async () => {
    const { served, inbox } = await serving();
    const h = await home(await client(served));
    await h.inbox.saveStream({
      id: "h",
      kind: "chat",
      members: [{ id: "me", kind: "agent" }, SELF],
      bindings: [{ bridge: "there", chat: "c1" }],
    });
    await h.say("read this");
    const c = h.connect();
    await inbox.read("there", "s");
    await until(
      async () => (await h.inbox.cursor("there", "h")).seen === 1,
      "the receipt",
    );
    await c.stop();
  });

  test("a read here is a read there", async () => {
    const { served, inbox, say } = await serving();
    const bridge = await client(served);
    const h = await home(bridge);
    const c = h.connect();
    await say("read this");
    await until(async () => (await h.texts()).length === 1, "the message");
    await h.inbox.seen("me", "h", 1);
    await h.inbox.sync([bridge], { reader: "me" });
    expect((await inbox.cursor("here", "s")).seen).toBe(1);
    await c.stop();
  });

  test("failures say whether to try again", async () => {
    const at = async (answer: Fetch) => {
      const about: WireAbout = {
        protocol: 1,
        id: "there",
        kind: "agent",
        limits: { maxChars: 9, attachments: false },
        can: {
          edit: false,
          retract: false,
          read: false,
          open: false,
          events: false,
        },
      };
      const b = await client({ fetch: answer }, { about, timeoutMs: 20 });
      expect([b.edit, b.retract, b.read, b.open, b.connect]).toEqual([
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
      ]);
      const e = await b
        .send({ chat: "c1" }, { text: "x" }, { key: "k" })
        .catch((e) => e);
      expect(e).toBeInstanceOf(BridgeError);
      return e as BridgeError;
    };
    const status = (n: number, headers = {}) =>
      at(async () => new Response("no", { status: n, headers }));
    expect((await status(503)).retryable).toBe(true);
    const busy = await status(429, { "retry-after": "2" });
    expect([busy.retryable, busy.retryAfterMs]).toEqual([true, 2000]);
    expect((await status(403)).retryable).toBe(false);
    expect(
      (
        await at(async () => {
          throw new Error("no network");
        })
      ).retryable,
    ).toBe(true);
    const slow = await at(
      (r) =>
        new Promise((_ok, no) =>
          r.signal.addEventListener("abort", () => no(new Error("aborted"))),
        ),
    );
    expect(slow.message).toContain("longer than 20 ms");
    expect(slow.retryable).toBe(true);
    // An id that is not ours would let the other side answer for it.
    expect(
      (await at(async () => Response.json({ externalId: "else" }))).retryable,
    ).toBe(false);
  });

  /** A client whose other side sends these events, then goes quiet. */
  async function told(
    events: object[],
    o: Partial<ProtocolBridgeOptions> = {},
  ) {
    const about: WireAbout = {
      protocol: 1,
      id: "there",
      kind: "person",
      limits: { maxChars: 99, attachments: true },
      can: {
        edit: false,
        retract: false,
        read: false,
        open: false,
        events: true,
      },
    };
    const answer: Fetch = async (r) => {
      if (r.method === "POST")
        return Response.json({
          externalId: ((await r.json()) as { key: string }).key,
        });
      const enc = new TextEncoder();
      return new Response(
        new ReadableStream({
          start(c) {
            for (const [i, e] of events.entries())
              c.enqueue(
                enc.encode(
                  frame({ id: String(i + 1), data: JSON.stringify(e) }),
                ),
              );
          },
        }),
      );
    };
    const h = await home(await client({ fetch: answer }, { about, ...o }));
    await h.say("ours");
    const ours = (await h.inbox.refs("h", 1))[0]?.externalId as string;
    return { h, ours };
  }

  test("the other side cannot write as someone here, nor change what we said", async () => {
    const base = { chat: "c1", at: "2999-01-01T00:00:00.000Z", text: "x" };
    const me = { id: "me", kind: "system" };
    const events: object[] = [{ type: "later", chat: "c1" }];
    const errors: unknown[] = [];
    const { h, ours } = await told(events, { onError: (e) => errors.push(e) });
    events.push(
      { type: "message", ...base, id: "1", author: me },
      { type: "message", ...base, id: `out:made-up`, author: me },
      { type: "edit", ...base, id: ours, author: me },
      { type: "retract", ...base, id: ours, author: me },
      { type: "message", chat: "c1", id: "2" },
      {
        type: "message",
        ...base,
        id: "3",
        author: { id: "there", kind: "person" },
      },
    );
    const c = h.connect();
    await until(() => h.place.get("after") === "7", "the events");
    await c.stop();
    const all = await h.inbox.history("h", { limit: 9 });
    expect(all.map((e) => [e.author.id, e.author.kind, e.text])).toEqual([
      ["me", "agent", "ours"],
      ["there/me", "agent", "x"],
      ["there", "person", "x"],
    ]);
    // Written later than now is written now.
    expect(Date.parse(all[1]?.at ?? "")).toBeLessThanOrEqual(Date.now());
    expect(errors).toHaveLength(1);
  });

  test("a silent event stream is taken for dead", async () => {
    const { h } = await told([], { silenceMs: 15 });
    await expect(h.connect().ended).rejects.toThrow("nothing was heard");
  });

  test("over a real server", async () => {
    const { served, inbox, say, texts } = await serving({ heartbeatMs: 10 });
    const server = Bun.serve({ port: 0, fetch: served.fetch });
    try {
      const bridge = await protocolBridge({
        id: "there",
        url: `http://localhost:${server.port}/a2a/`,
        token: "token-here",
        silenceMs: 1_000,
      });
      const h = await home(bridge);
      const c = h.connect();
      await h.say("over the wire");
      expect(await texts()).toEqual(["over the wire"]);
      await say("and back");
      await until(async () => (await h.texts()).length === 2, "the answer");
      await inbox.read("there", "s");
      await c.stop();
      await say("while away");
      const again = h.connect();
      await until(async () => (await h.texts()).length === 3, "caught up");
      await again.stop();
    } finally {
      served.close();
      await server.stop(true);
    }
  });
});

describe("the event stream's text", () => {
  test("frames come whole however the text is cut", () => {
    const all =
      ': hi\n\nid: 1\ndata: {"a":\ndata: 1}\n\nid: 2\r\n\r\ndata:x\rid:3\r\revent: y\n\nid: 4\n\n';
    const want = [
      { id: "1", data: '{"a":\n1}' },
      { id: "2" },
      { data: "x", id: "3" },
      { id: "4" },
    ];
    for (let size = 1; size <= all.length; size++) {
      const next = frames();
      const got = [];
      for (let i = 0; i < all.length; i += size)
        got.push(...next(all.slice(i, i + size)));
      expect(got).toEqual(want);
    }
  });
});
