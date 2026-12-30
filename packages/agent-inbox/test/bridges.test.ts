import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import {
  BridgeError,
  type BridgeKv,
  type BridgeLink,
  type LinkState,
  runBridges,
} from "../src/bridges.ts";
import {
  type AppendInput,
  type AppendOptions,
  type Binding,
  createInbox,
  createMemoryStore,
  createPgStore,
  createSqliteStore,
  type Deliver,
  defaultDeliver,
  entryLine,
  type Identity,
  type InboxEvent,
  type InboxItem,
  type InboxStore,
  inboxArchive,
  inboxText,
  itemLine,
  type Member,
  type Stream,
} from "../src/index.ts";
import { scriptedBridge } from "../src/testing.ts";
import { bridgeContract } from "../src/testkit.ts";

// One PGlite for the file, each case under its own prefix. Starting one takes
// seconds and holds the JS thread, so it is awaited here: started inside a
// test, or behind one, that time counts against the test's timeout.
const pglite = await PGlite.create();

const P = { id: "p", kind: "person" as const };
const S: Stream = {
  id: "s",
  kind: "chat",
  members: [P, { id: "a", kind: "agent" }],
  bindings: [{ bridge: "tg", chat: "1" }],
};
const target = { chat: "1" };

const kv = (): BridgeKv => {
  const m = new Map<string, unknown>();
  return {
    get: async (k) => m.get(k),
    set: async (k, v) => void m.set(k, v),
  };
};

const tick = () => new Promise((r) => setTimeout(r, 0));

async function setup() {
  const inbox = createInbox({ store: createMemoryStore() });
  await inbox.saveStream(S);
  const events: InboxEvent[] = [];
  inbox.on((e) => events.push(e));
  return { inbox, events, port: inbox.port("tg", { kv: kv() }) };
}

describe("bridge contract", () => {
  bridgeContract(
    (name, fn) => test(`everything: ${name}`, fn),
    () => {
      const bridge = scriptedBridge({
        id: "tg",
        edit: true,
        retract: true,
        open: true,
        connect: true,
        read: true,
      });
      let n = 0;
      return {
        bridge,
        target,
        peer: "someone",
        other: {
          say: (text) =>
            bridge.say({
              ...target,
              externalId: `in${++n}`,
              author: P,
              body: { text },
            }),
          read: (id) => bridge.receipt(target, id, "p"),
          wasRead: (id) => bridge.receipts.some((r) => r.externalId === id),
          status: async (state) => bridge.status(target, state),
        },
      };
    },
  );
  bridgeContract(
    (name, fn) => test(`send only: ${name}`, fn),
    () => ({ bridge: scriptedBridge(), target }),
  );

  test("a bridge that repeats itself or never stops fails it", async () => {
    const cases: Record<string, () => Promise<void>> = {};
    bridgeContract(
      (name, fn) => {
        cases[name] = fn;
      },
      () => {
        const bridge = scriptedBridge({ id: "tg", connect: true });
        const connect = bridge.connect as NonNullable<typeof bridge.connect>;
        let n = 0;
        return {
          bridge: {
            ...bridge,
            // Ids of its own for what it reads back: nothing recognises a repeat.
            connect: (port, signal) =>
              connect(
                {
                  ...port,
                  kv: kv(),
                  ingest: (i) =>
                    port.ingest({ ...i, externalId: `${i.externalId}-${++n}` }),
                },
                signal,
              ),
          },
          target,
          other: {
            say: (text) =>
              bridge.say({
                ...target,
                externalId: text,
                author: P,
                body: { text },
              }),
          },
        };
      },
    );
    await expect(
      cases["connect: messages come in once, across a dropped connection"]?.(),
    ).rejects.toThrow("each once, in order");
  });
});

describe("the port", () => {
  test("ingest fills in the bridge's id; bound finds the stream", async () => {
    const { inbox, port } = await setup();
    const message = {
      ...target,
      externalId: "1",
      author: P,
      body: { text: "hi" },
    };
    expect((await port.ingest(message)).status).toBe("added");
    expect((await port.ingest(message)).status).toBe("duplicate");
    expect(await inbox.bound({ bridge: "tg", chat: "1" })).toBe("s");
    expect(await inbox.bound({ bridge: "tg", chat: "1", thread: "x" })).toBe(
      null,
    );
    expect(await inbox.bound({ bridge: "other", chat: "1" })).toBe(null);
  });

  test("a receipt moves the member's seen, forward only, and writes no entry", async () => {
    const { inbox, events, port } = await setup();
    const tg = scriptedBridge({ id: "tg", maxChars: 5 });
    await inbox.append("s", { author: "a", body: { text: "one" } });
    await inbox.append("s", { author: "a", body: { text: "two two" } });
    await inbox.sync([tg]);
    const ids = tg.sent.map((s) => s.externalId);
    expect(ids).toHaveLength(3);
    // The first part of the second entry counts for the entry.
    await port.read(target, ids[1] as string, "p");
    expect(await inbox.cursor("p", "s")).toMatchObject({ seen: 2, told: 2 });
    await port.read(target, ids[0] as string, "p");
    expect((await inbox.cursor("p", "s")).seen).toBe(2);
    await port.read(target, ids[0] as string, "stranger");
    expect((await inbox.cursor("stranger", "s")).seen).toBe(0);
    expect(events.filter((e) => e.kind === "seen")).toEqual([
      { kind: "seen", reader: "p", stream: "s", seen: 2 },
    ]);
    expect(await inbox.head()).toBe(2);
  });

  test("a receipt that comes before the send stored its id is kept for it", async () => {
    const { inbox, port } = await setup();
    const tg = scriptedBridge({ id: "tg" });
    await inbox.append("s", { author: "a", body: { text: "one" } });
    await inbox.sync([
      {
        ...tg,
        send: async (...a) => {
          const r = await tg.send(...a);
          await port.read(target, r.externalId, "p");
          expect((await inbox.cursor("p", "s")).seen).toBe(0);
          return r;
        },
      },
    ]);
    expect((await inbox.cursor("p", "s")).seen).toBe(1);
  });

  test("status is an event with the stream, in order, never an entry", async () => {
    const { inbox, events, port } = await setup();
    port.status(target, "working");
    port.status({ chat: "unknown" }, "gone");
    port.status(target, "idle");
    await tick();
    await tick();
    expect(events).toEqual([
      { kind: "status", bridge: "tg", target, stream: "s", state: "working" },
      {
        kind: "status",
        bridge: "tg",
        target: { chat: "unknown" },
        stream: null,
        state: "gone",
      },
      { kind: "status", bridge: "tg", target, stream: "s", state: "idle" },
    ]);
    expect(await inbox.head()).toBe(0);
  });

  test("seen is told however a reader moves it, except by writing", async () => {
    const { inbox, events } = await setup();
    const seen = () =>
      events.flatMap((e) => (e.kind === "seen" ? [[e.reader, e.seen]] : []));
    await inbox.append("s", { author: "p", body: { text: "1" } });
    expect(seen()).toEqual([]);
    await inbox.read("a", "s", { peek: true });
    expect(seen()).toEqual([]);
    await inbox.read("a", "s");
    await inbox.read("a", "s");
    await inbox.append("s", { author: "p", body: { text: "2" } });
    await inbox.seen("a", "s", 2);
    await inbox.append("s", { author: "p", body: { text: "3" } });
    await inbox.done("a", "s");
    await inbox.append("s", { author: "p", body: { text: "4" } });
    const held = await inbox.append("s", { author: "a", body: { text: "x" } });
    expect(held.status).toBe("held");
    expect(seen()).toEqual([
      ["a", 1],
      ["a", 2],
      ["a", 3],
      ["a", 4],
    ]);
  });
});

describe("sync, with more than one bridge about", () => {
  test("others' pending deliveries do not use up the limit", async () => {
    const { inbox } = await setup();
    await inbox.saveStream({
      ...S,
      id: "down",
      bindings: [{ bridge: "down", chat: "1" }],
    });
    const say = (stream: string, text: string) =>
      inbox.append(stream, { author: "a", body: { text } });
    for (const text of ["1", "2", "3"]) await say("down", text);
    await say("s", "up");
    const tg = scriptedBridge({ id: "tg" });
    expect((await inbox.sync([tg], { limit: 2 })).sent).toBe(1);
  });

  test("two syncs at once over a bridge that knows its keys send once and both end well", async () => {
    const { inbox } = await setup();
    const tg = scriptedBridge({ id: "tg" });
    await inbox.append("s", { author: "a", body: { text: "one" } });
    const slow = {
      ...tg,
      send: async (...a: Parameters<typeof tg.send>) => {
        const r = await tg.send(...a);
        await new Promise((ok) => setTimeout(ok, 5));
        return r;
      },
    };
    expect(await Promise.all([inbox.sync([slow]), inbox.sync([slow])])).toEqual(
      [
        { sent: 1, retried: 0, failed: 0 },
        { sent: 1, retried: 0, failed: 0 },
      ],
    );
    expect(tg.sent).toHaveLength(1);
    const [ref] = await inbox.refs("s", 1);
    expect(ref).toEqual({
      bridge: "tg",
      chat: "1",
      externalId: "9001",
      stream: "s",
      seq: 1,
    });
    const at = { bridge: "tg", chat: "1" };
    expect((await inbox.find({ ...at, externalId: "9001" }))?.body.text).toBe(
      "one",
    );
    expect(await inbox.find({ ...at, externalId: "?" })).toBeNull();
  });
});

describe("what was read here is told there", () => {
  const come = (inbox: Awaited<ReturnType<typeof setup>>["inbox"], n: number) =>
    inbox.ingest({
      bridge: "tg",
      ...target,
      externalId: `m${n}`,
      author: P,
      body: { text: `number ${n}` },
    });

  test("up to the last message from there, once, as the reader's seen moves", async () => {
    const { inbox } = await setup();
    const tg = scriptedBridge({ id: "tg", read: true });
    const sync = () => inbox.sync([tg], { reader: "a" });
    await come(inbox, 1);
    await come(inbox, 2);
    await sync();
    expect(tg.receipts).toEqual([]);
    await inbox.seen("a", "s", 1);
    await sync();
    await sync();
    expect(tg.receipts).toEqual([{ target, externalId: "m1" }]);
    // What was written here is not theirs to hear about; the message before it is.
    await inbox.append("s", { author: "p", body: { text: "from the app" } });
    await inbox.seen("a", "s", 3);
    await sync();
    expect(tg.receipts.slice(1)).toEqual([{ target, externalId: "m2" }]);
    await inbox.append("s", { author: "p", body: { text: "again" } });
    await inbox.seen("a", "s", 4);
    await sync();
    expect(tg.receipts).toHaveLength(2);
  });

  test("nobody's unless a reader is named, and not to a bridge that takes none", async () => {
    const { inbox } = await setup();
    const tg = scriptedBridge({ id: "tg", read: true });
    await come(inbox, 1);
    await inbox.seen("a", "s", 1);
    await inbox.sync([tg]);
    await inbox.sync([tg], { reader: "p" });
    await inbox.sync([scriptedBridge({ id: "tg" })], { reader: "a" });
    expect(tg.receipts).toEqual([]);
    await inbox.sync([tg], { reader: "a" });
    expect(tg.receipts).toHaveLength(1);
  });

  test("a message that came from another chat of the bridge is told there only", async () => {
    const { inbox } = await setup();
    await inbox.saveStream({
      ...S,
      bindings: [
        { bridge: "tg", chat: "1" },
        { bridge: "tg", chat: "2", thread: "t" },
      ],
    });
    const tg = scriptedBridge({ id: "tg", read: true });
    await inbox.ingest({
      bridge: "tg",
      chat: "2",
      thread: "t",
      externalId: "m1",
      author: P,
      body: { text: "from the second" },
    });
    await inbox.seen("a", "s", 1);
    await inbox.sync([tg], { reader: "a" });
    expect(tg.sent.map((s) => s.target.chat)).toEqual(["1"]);
    expect(tg.receipts).toEqual([
      { target: { chat: "2", thread: "t" }, externalId: "m1" },
    ]);
  });

  test("one that fails is tried again later or let go, and holds up no message", async () => {
    let time = Date.parse("2026-01-01T00:00:00Z");
    const inbox = createInbox({
      store: createMemoryStore(),
      now: () => new Date(time).toISOString(),
    });
    await inbox.saveStream(S);
    let calls = 0;
    let fail: Error | null = new BridgeError("busy", {
      retryable: true,
      retryAfterMs: 1_000,
    });
    const tg = {
      ...scriptedBridge({ id: "tg" }),
      read: async () => {
        calls++;
        if (fail) throw fail;
      },
    };
    const sync = () => inbox.sync([tg], { reader: "a" });
    await come(inbox, 1);
    await inbox.seen("a", "s", 1);
    await inbox.append("s", { author: "a", body: { text: "hello" } });
    expect((await sync()).sent).toBe(1);
    await sync();
    expect(calls).toBe(1);
    time += 1_001;
    fail = new BridgeError("no receipts here", { retryable: false });
    await sync();
    await sync();
    expect(calls).toBe(2);
    fail = null;
    await come(inbox, 2);
    await inbox.seen("a", "s", 3);
    await sync();
    expect(calls).toBe(3);
  });

  test("what was told is kept over a restart, in each store", async () => {
    const stores: InboxStore[] = [
      createSqliteStore({ db: new Database(":memory:") }),
      await createPgStore({ client: pglite, prefix: "told_" }),
    ];
    for (const store of stores) {
      const inbox = createInbox({ store });
      await inbox.saveStream(S);
      await come(inbox, 1);
      await inbox.seen("a", "s", 1);
      const tg = scriptedBridge({ id: "tg", read: true });
      await inbox.sync([tg], { reader: "a" });
      await createInbox({ store }).sync([tg], { reader: "a" });
      expect(tg.receipts).toHaveLength(1);
    }
  });
});

describe("where a message came from", () => {
  test("what came in says through which bridge, also to the reader; what was written here does not", async () => {
    const { inbox, port } = await setup();
    await port.ingest({
      ...target,
      externalId: "1",
      author: { ...P, name: "Pat" },
      body: { text: "hi" },
    });
    await inbox.append(
      "s",
      { author: "a", body: { text: "yes?" } },
      { basis: null },
    );
    const [came, wrote] = await inbox.history("s", { limit: 5 });
    expect([came?.via, wrote?.via]).toEqual(["tg", undefined]);
    if (!came || !wrote) throw new Error("no entries");
    expect(entryLine(came)).toContain(" Pat via tg id=");
    expect(entryLine(wrote)).toContain(" a (agent) id=");
    expect(inboxText().chat([came])).toBe(`[${came.at}] (via tg) hi`);
    const [item] = await inbox.list("a");
    expect(item?.latest?.via).toBe("tg");
    expect(itemLine(item as InboxItem, came.at)).toContain(
      "latest Pat via tg:",
    );
  });
});

describe("identify", () => {
  const known: Record<string, Member> = {
    "tg:1": P,
    "fs:u9": P,
  };
  const both = async (route = false) => {
    const asked: Identity[] = [];
    const inbox = createInbox({
      store: createMemoryStore(),
      identify: async (who) => {
        asked.push(who);
        return known[`${who.bridge}:${who.id}`] ?? null;
      },
      ...(route
        ? {
            route: (i) => ({
              id: `with-${i.author.id}`,
              kind: "chat",
              members: [i.author, { id: "a", kind: "agent" as const }],
              bindings: [],
            }),
          }
        : {}),
    });
    await inbox.saveStream({
      ...S,
      bindings: [...S.bindings, { bridge: "fs", chat: "2", thread: "t" }],
    });
    const from = (bridge: string, chat: string, id: string, thread?: string) =>
      inbox.ingest({
        bridge,
        chat,
        ...(thread ? { thread } : {}),
        externalId: `${bridge}${id}`,
        author: { id, kind: "person", name: "shown" },
        body: { text: bridge },
      });
    return { inbox, asked, from };
  };

  test("one person on two platforms is one member of one stream", async () => {
    const { inbox, asked, from } = await both();
    await from("tg", "1", "1");
    await from("fs", "2", "u9", "t");
    expect(
      (await inbox.history("s", { limit: 5 })).map((e) => [e.author, e.via]),
    ).toEqual([
      [P, "tg"],
      [P, "fs"],
    ]);
    expect((await inbox.stream("s"))?.members).toEqual(S.members);
    expect(asked[1]).toEqual({
      bridge: "fs",
      chat: "2",
      thread: "t",
      id: "u9",
      kind: "person",
      name: "shown",
    });
  });

  test("null leaves the identity as the member; route gets the member", async () => {
    const { inbox, from } = await both(true);
    await from("tg", "1", "77");
    expect((await inbox.stream("s"))?.members.at(-1)).toEqual({
      id: "77",
      kind: "person",
      name: "shown",
    });
    await from("tg", "new", "1");
    expect((await inbox.stream("with-p"))?.seq).toBe(1);
  });

  test("a read receipt is the member's too", async () => {
    const { inbox, asked } = await both();
    await inbox.append("s", { author: "a", body: { text: "hello" } });
    const tg = scriptedBridge({ id: "tg" });
    await inbox.sync([tg]);
    await inbox
      .port("tg", { kv: kv() })
      .read(target, tg.sent[0]?.externalId ?? "", "1");
    expect((await inbox.cursor("p", "s")).seen).toBe(1);
    expect(asked).toEqual([{ bridge: "tg", chat: "1", id: "1" }]);
  });
});

describe("deliver", () => {
  const TG = { bridge: "tg", chat: "1" };
  const FS = { bridge: "fs", chat: "2" };
  const two = async (deliver?: Deliver) => {
    const inbox = createInbox({
      store: createMemoryStore(),
      ...(deliver ? { deliver } : {}),
    });
    await inbox.saveStream({ ...S, bindings: [TG, FS] });
    const bridges = {
      tg: scriptedBridge({ id: "tg", edit: true }),
      fs: scriptedBridge({ id: "fs", edit: true }),
    };
    /** What each got since the last time. */
    const went = async () => {
      const before = [bridges.tg.sent.length, bridges.fs.sent.length];
      const r = await inbox.sync([bridges.tg, bridges.fs]);
      return {
        tg: bridges.tg.sent.slice(before[0]).map((x) => x.part.text),
        fs: bridges.fs.sent.slice(before[1]).map((x) => x.part.text),
        failed: r.failed,
      };
    };
    const say = (
      text: string,
      o: AppendOptions = {},
      input: Partial<AppendInput> = {},
    ) =>
      inbox.append(
        "s",
        { author: "a", body: { text }, ...input },
        { basis: null, ...o },
      );
    const from = (b: typeof TG, text: string) =>
      inbox.ingest({ ...b, externalId: text, author: P, body: { text } });
    return { inbox, bridges, went, say, from };
  };

  test("by default everywhere but where it came from, and no events", async () => {
    const { went, say, from } = await two();
    await from(TG, "in");
    expect(await went()).toEqual({ tg: [], fs: ["in"], failed: 0 });
    await say("out");
    expect(await went()).toEqual({ tg: ["out"], fs: ["out"], failed: 0 });
    await say("job", {}, { kind: "event" });
    expect(await went()).toEqual({ tg: [], fs: [], failed: 0 });
  });

  test("a hook decides: here, where they last wrote, and some events", async () => {
    const seen: (Binding | null)[] = [];
    const { went, say, from } = await two(async (out) => {
      seen.push(out.from);
      if (out.entry.kind === "event")
        return out.entry.body.data?.tell ? out.stream.bindings : [];
      if (out.from) return defaultDeliver(out);
      const last = (await out.recent(10)).find((e) => e.via !== undefined);
      return out.stream.bindings.filter((b) => b.bridge === last?.via);
    });
    await from(TG, "one");
    await from(FS, "two");
    await went();
    await say("answer");
    expect(await went()).toEqual({ tg: [], fs: ["answer"], failed: 0 });
    await say("quiet", {}, { kind: "event" });
    await say(
      "",
      {},
      { kind: "event", body: { text: "loud", data: { tell: 1 } } },
    );
    expect(await went()).toEqual({ tg: ["loud"], fs: ["loud"], failed: 0 });
    expect(seen.slice(0, 3)).toEqual([TG, FS, null]);
  });

  test("append names the chats itself; none: it stays in the record", async () => {
    let asked = 0;
    const { inbox, went, say } = await two(() => {
      asked++;
      return [];
    });
    await say("to fs", { deliver: [FS, FS] });
    expect(await went()).toEqual({ tg: [], fs: ["to fs"], failed: 0 });
    await say("a note", { deliver: [] });
    expect(await went()).toEqual({ tg: [], fs: [], failed: 0 });
    expect(asked).toBe(0);
    expect((await inbox.history("s", { limit: 5 })).at(-1)?.text).toBe(
      "a note",
    );
  });

  test("a change goes only where its message is", async () => {
    const { bridges, went, say } = await two();
    await say("to fs", { deliver: [FS] });
    await say("a note", { deliver: [] });
    await went();
    await say("changed", {}, { kind: "edit", target: 1 });
    await say("changed too", {}, { kind: "edit", target: 2 });
    expect(await went()).toEqual({ tg: [], fs: [], failed: 0 });
    expect(bridges.fs.edited.map((e) => e.parts[0]?.text)).toEqual(["changed"]);
    expect(bridges.tg.edited).toEqual([]);
  });

  test("a hook that throws leaves nothing written", async () => {
    const { inbox, say, from } = await two(() => {
      throw new Error("no idea");
    });
    await expect(say("x")).rejects.toThrow("no idea");
    await expect(from(TG, "y")).rejects.toThrow("no idea");
    expect((await inbox.stream("s"))?.seq).toBe(0);
  });
});

describe("runBridges", () => {
  const until = async (
    cond: () => boolean | Promise<boolean>,
    what: string,
  ) => {
    const end = Date.now() + 2_000;
    while (!(await cond())) {
      if (Date.now() > end) throw new Error(`timed out: ${what}`);
      await new Promise((r) => setTimeout(r, 2));
    }
  };
  const said = (n: number, chat = "1") => ({
    chat,
    externalId: `r${chat}-${n}`,
    author: P,
    body: { text: `said ${n}` },
  });

  test("each bridge is connected until closed, with the place the caller gives it; one without an inbound side is left alone", async () => {
    const { inbox } = await setup();
    const tg = scriptedBridge({ id: "tg", connect: true });
    const places: Record<string, BridgeKv> = {};
    const running = runBridges({
      inbox,
      bridges: [tg, scriptedBridge({ id: "out" })],
      kv: (id) => {
        places[id] = kv();
        return places[id];
      },
    });
    await until(() => tg.connected, "connected");
    await tg.say(said(1));
    expect((await inbox.stream("s"))?.seq).toBe(1);
    expect(Object.keys(places)).toEqual(["tg"]);
    expect(await places.tg?.get("at")).toBe(1);
    await running.close();
    expect(tg.connected).toBe(false);
  });

  test("a connection that fails is reported and made again, and catches up", async () => {
    const { inbox } = await setup();
    const tg = scriptedBridge({ id: "tg", connect: true });
    const connect = tg.connect as NonNullable<typeof tg.connect>;
    let calls = 0;
    tg.connect = async (port, signal) => {
      if (++calls < 3) throw new Error(`down ${calls}`);
      await connect(port, signal);
    };
    await tg.say(said(1));
    const errors: string[] = [];
    const running = runBridges({
      inbox,
      bridges: [tg],
      kv,
      reconnectMs: [1],
      onError: (id, e) => {
        errors.push(`${id}: ${(e as Error).message}`);
        throw new Error("a listener's own trouble");
      },
    });
    await until(async () => (await inbox.stream("s"))?.seq === 1, "caught up");
    expect(errors).toEqual(["tg: down 1", "tg: down 2"]);
    await running.close();
  });

  test("a status does not outlive its connection", async () => {
    const { inbox, events } = await setup();
    let drop = () => {};
    const running = runBridges({
      inbox,
      bridges: [
        {
          ...scriptedBridge({ id: "tg" }),
          connect: async (port) => {
            port.status(target, "working");
            await new Promise<void>((r) => {
              drop = r;
            });
          },
        },
      ],
      kv,
      reconnectMs: [60_000],
    });
    const states = () =>
      events.flatMap((e) => (e.kind === "status" ? [e.state] : []));
    await until(() => states().length === 1, "working");
    drop();
    await until(() => states().length === 2, "idle");
    expect(states()).toEqual(["working", "idle"]);
    await running.close();
  });

  test("its hooks are asked before the inbox's; null leaves it to those", async () => {
    const stream = (id: string): Stream => ({
      id,
      kind: "chat",
      members: [{ id: "a", kind: "agent" }],
      bindings: [],
    });
    const inbox = createInbox({
      store: createMemoryStore(),
      identify: (who) => ({ id: `host:${who.id}`, kind: "person" }),
      route: (i) => stream(`host-${i.chat}`),
    });
    const tg = scriptedBridge({ id: "tg", connect: true });
    const running = runBridges({
      inbox,
      bridges: [tg],
      kv,
      identify: (who) =>
        who.id === "p" ? { id: "pat", kind: "person" } : null,
      route: (i) => (i.author.id === "pat" ? stream(`own-${i.chat}`) : null),
    });
    await until(() => tg.connected, "connected");
    await tg.say(said(1, "7"));
    await tg.say({ ...said(2, "8"), author: { id: "z", kind: "person" } });
    const members = async (id: string) =>
      (await inbox.stream(id))?.members.map((m) => m.id);
    expect(await members("own-7")).toEqual(["a", "pat"]);
    expect(await members("host-8")).toEqual(["a", "host:z"]);
    // A receipt is the same member's.
    await inbox.append(
      "own-7",
      { author: "a", body: { text: "hi" } },
      { basis: null },
    );
    await inbox.sync([tg]);
    await tg.receipt({ chat: "7" }, tg.sent[0]?.externalId ?? "", "p");
    expect((await inbox.cursor("pat", "own-7")).seen).toBe(2);
    await running.close();
  });

  test("a stream without a title takes the chat's name; one it has stays", async () => {
    const { inbox, port } = await setup();
    await port.ingest({ ...said(1, "1"), chatName: "Team" });
    await port.ingest({ ...said(2, "1"), chatName: "Renamed" });
    expect((await inbox.stream("s"))?.title).toBe("Team");
    expect((await inbox.history("s", { limit: 5 })).length).toBe(2);
  });

  test("whom it names is a member as an author is; naming the bridge's own account mentions whom it speaks for", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream({ ...S, bindings: [{ bridge: "tg", chat: "7" }] });
    const tg = scriptedBridge({ id: "tg", connect: true });
    const running = runBridges({
      inbox,
      bridges: [tg],
      kv,
      identify: (who) =>
        who.id === "tg:9" ? { id: "pat", kind: "person" } : null,
      self: "a",
    });
    await until(() => tg.connected, "connected");
    await tg.say({ ...said(1, "7"), mentions: ["tg:9", "tg:5", "tg:9"] });
    await tg.say({ ...said(2, "7"), mentionsSelf: true });
    await tg.say(said(3, "7"));
    expect((await inbox.read("a", "s")).entries.map((e) => e.mentions)).toEqual(
      [["pat", "tg:5"], ["a"], undefined],
    );
    await running.close();
    // Without whom it speaks for, it names nobody.
    const { inbox: other, port } = await setup();
    await port.ingest({ ...said(4, "1"), mentionsSelf: true });
    const [alone] = (await other.read("a", "s")).entries;
    expect(alone?.text).toBe("said 4");
    expect(alone?.mentions).toBeUndefined();
  });

  test("how each stands is known: tried, connected, down since when and why, nothing to connect with", async () => {
    const { inbox } = await setup();
    const key = `sk-${"aB3".repeat(8)}`;
    let tries = 0;
    let drop = (_: Error) => {};
    let say = (_: LinkState) => {};
    const said: BridgeLink[] = [];
    const found: BridgeLink[][] = [];
    const running = runBridges({
      inbox,
      bridges: [
        {
          ...scriptedBridge({ id: "tg" }),
          connect: (p) => {
            say = (state) => p.link?.(state);
            if (++tries < 3) throw new Error(`refused ${tries} ${key}`);
            p.link?.("connected");
            p.link?.("connected");
            return new Promise<void>((_, no) => {
              drop = no;
            });
          },
        },
        scriptedBridge({ id: "out" }),
      ],
      kv,
      reconnectMs: [5, 5, 60_000],
      onLink: (l) => {
        said.push(l);
        found.push(running.links());
        throw new Error("a listener's own trouble");
      },
    });
    expect(running.links()).toMatchObject([
      { bridge: "tg", state: "connecting" },
    ]);
    await until(() => running.links()[0]?.state === "connected", "connected");
    // Whoever hears of it finds it there.
    expect(found).toEqual(said.map((l) => [l]));
    expect(said.map((l) => [l.state, l.failures, l.error])).toEqual([
      ["down", 1, "refused 1 •••"],
      ["connecting", 1, "refused 1 •••"],
      ["down", 2, "refused 2 •••"],
      ["connecting", 2, "refused 2 •••"],
      ["connected", undefined, undefined],
    ]);
    // It is down since the first of them, however often it is tried.
    const [first, , second] = said;
    expect(second?.downSince).toBe(first?.downSince as number);
    expect(second?.retryAt).toBeGreaterThanOrEqual(second?.since ?? 0);
    expect(running.links()[0]).not.toHaveProperty("downSince");

    drop(new Error("gone"));
    await until(() => running.links()[0]?.state === "down", "down again");
    expect(running.links()[0]).toMatchObject({ failures: 1, error: "gone" });
    // Its next try is a minute away, unless someone asks for it.
    expect(running.retry("out")).toBe(false);
    expect(running.retry("tg")).toBe(true);
    await until(() => running.links()[0]?.state === "connected", "asked for");
    expect(running.retry("tg")).toBe(false);
    // What the bridge says of itself: another account, or none.
    say("connecting");
    expect(running.links()[0]).not.toHaveProperty("error");
    say("idle");
    expect(running.links()).toMatchObject([{ bridge: "tg", state: "idle" }]);
    await running.close();
    expect(running.links()).toEqual([]);
  });

  test("a bridge that never says is connected once something comes from it", async () => {
    const { inbox } = await setup();
    const tg = scriptedBridge({ id: "tg", connect: true });
    const running = runBridges({ inbox, bridges: [tg], kv });
    await until(() => tg.connected, "connected");
    expect(running.links()[0]?.state).toBe("connecting");
    await tg.say(said(1));
    expect(running.links()[0]?.state).toBe("connected");
    await running.close();
  });

  test("one that does not stop does not hold up closing; two with one id are refused", async () => {
    const { inbox } = await setup();
    const stuck = {
      ...scriptedBridge({ id: "tg" }),
      connect: () => new Promise<void>(() => {}),
    };
    const running = runBridges({ inbox, bridges: [stuck], kv, closeMs: 5 });
    await running.close();
    expect(() => runBridges({ inbox, bridges: [stuck, stuck], kv })).toThrow(
      "one id",
    );
  });
});

describe("scripted bridge", () => {
  test("open is recorded; what it says while down is caught up from its kv", async () => {
    const { inbox } = await setup();
    const tg = scriptedBridge({ id: "tg", open: true, connect: true });
    expect(await tg.open?.("bob", { title: "t" })).toEqual({ chat: "open-1" });
    expect(tg.opened).toEqual([
      { peer: "bob", title: "t", target: { chat: "open-1" } },
    ]);
    const port = inbox.port("tg", { kv: kv() });
    const say = (text: string) =>
      tg.say({ ...target, externalId: text, author: P, body: { text } });
    await say("before");
    for (const text of ["one", "two"]) {
      const ctrl = new AbortController();
      const ended = tg.connect?.(port, ctrl.signal);
      expect(tg.connected).toBe(true);
      await say(text);
      ctrl.abort();
      await ended;
      expect(tg.connected).toBe(false);
    }
    expect(
      (await inbox.history("s", { limit: 10 })).map((e) => e.text),
    ).toEqual(["before", "one", "two"]);
  });
});

/** The tables of 0.1 with a `channel` column, as that version created them. */
const old = (p: string) => [
  `CREATE TABLE ${p}stream (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT, parent TEXT, settle TEXT,
    members TEXT NOT NULL, bindings TEXT NOT NULL,
    seq INTEGER NOT NULL DEFAULT 0, last_at TEXT)`,
  `CREATE TABLE ${p}member (
    stream TEXT NOT NULL, member TEXT NOT NULL, PRIMARY KEY (stream, member))`,
  `CREATE TABLE ${p}binding (
    channel TEXT NOT NULL, chat TEXT NOT NULL, thread TEXT NOT NULL, stream TEXT NOT NULL,
    PRIMARY KEY (channel, chat, thread))`,
  `CREATE TABLE ${p}entry (
    stream TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL UNIQUE,
    author TEXT NOT NULL, author_id TEXT NOT NULL, at TEXT NOT NULL, kind TEXT NOT NULL,
    body TEXT NOT NULL, mentions TEXT, reply_to INTEGER, target INTEGER, key TEXT,
    rev INTEGER NOT NULL UNIQUE, PRIMARY KEY (stream, seq))`,
  `CREATE TABLE ${p}rev (id INTEGER PRIMARY KEY, rev INTEGER NOT NULL)`,
  `CREATE TABLE ${p}external (
    channel TEXT NOT NULL, chat TEXT NOT NULL, external_id TEXT NOT NULL,
    stream TEXT NOT NULL, seq INTEGER NOT NULL, n INTEGER NOT NULL,
    PRIMARY KEY (channel, chat, external_id))`,
  `CREATE INDEX ${p}external_of ON ${p}external (stream, seq, n)`,
  `CREATE TABLE ${p}delivery (
    stream TEXT NOT NULL, seq INTEGER NOT NULL, channel TEXT NOT NULL, chat TEXT NOT NULL,
    thread TEXT, state TEXT NOT NULL, external_ids TEXT NOT NULL, attempts INTEGER NOT NULL,
    next_at TEXT NOT NULL, reason TEXT, PRIMARY KEY (stream, seq, channel, chat))`,
  `CREATE INDEX ${p}delivery_due ON ${p}delivery (state, next_at)`,
  `CREATE TABLE ${p}cursor (
    reader TEXT NOT NULL, stream TEXT NOT NULL, seen INTEGER NOT NULL,
    told INTEGER NOT NULL, done INTEGER NOT NULL, PRIMARY KEY (reader, stream))`,
  `INSERT INTO ${p}cursor VALUES ('p', 's', 2, 2, 0), ('a', 's', 1, 2, 0)`,
  `INSERT INTO ${p}rev (id, rev) VALUES (1, 2)`,
  `INSERT INTO ${p}stream VALUES ('s', 'chat', NULL, NULL, NULL,
    '[{"id":"p","kind":"person"},{"id":"a","kind":"agent"}]',
    '[{"channel":"tg","chat":"1"},{"channel":"fs","chat":"2","thread":"t"}]', 2, '2026-01-01T00:00:02.000Z')`,
  `INSERT INTO ${p}stream VALUES ('local', 'chat', NULL, NULL, NULL, '[]', '[]', 0, NULL)`,
  `INSERT INTO ${p}member VALUES ('s', 'p'), ('s', 'a')`,
  `INSERT INTO ${p}binding VALUES ('tg', '1', '', 's'), ('fs', '2', 't', 's')`,
  `INSERT INTO ${p}entry VALUES
    ('s', 1, 'e1', '{"id":"p","kind":"person"}', 'p', '2026-01-01T00:00:01.000Z', 'message', '{"text":"q"}', NULL, NULL, NULL, NULL, 1),
    ('s', 2, 'e2', '{"id":"a","kind":"agent"}', 'a', '2026-01-01T00:00:02.000Z', 'message', '{"text":"channel"}', NULL, 1, NULL, NULL, 2)`,
  `INSERT INTO ${p}external VALUES ('tg', '1', '501', 's', 1, 0)`,
  `INSERT INTO ${p}delivery VALUES ('s', 2, 'tg', '1', NULL, 'pending', '[]', 0, '2026-01-01T00:00:02.000Z', NULL)`,
];

describe("a database from before the rename", () => {
  let n = 0;
  const dialects: Record<string, () => Promise<() => Promise<InboxStore>>> = {
    sqlite: async () => {
      const file = join(mkdtempSync(join(tmpdir(), "bridges-")), "inbox.db");
      const db = new Database(file);
      for (const s of old("inbox_")) db.exec(s);
      db.close();
      return async () => createSqliteStore({ db: new Database(file) });
    },
    pg: async () => {
      const prefix = `Old${n++}_`;
      for (const s of old(prefix)) await pglite.query(s);
      return () => createPgStore({ client: pglite, prefix });
    },
  };

  test.each(Object.keys(dialects))(
    "%s: is migrated in place when opened, with everything it held",
    async (name) => {
      const open = await (
        dialects[name] as (typeof dialects)[keyof typeof dialects]
      )();
      // Two processes start at once; one of them finds it done.
      const [store] = await Promise.all([open(), open()]);
      const inbox = createInbox({ store: store as InboxStore });
      expect((await inbox.stream("s"))?.bindings).toEqual([
        { bridge: "tg", chat: "1" },
        { bridge: "fs", chat: "2", thread: "t" },
      ]);
      expect((await inbox.stream("local"))?.bindings).toEqual([]);
      expect(await inbox.bound({ bridge: "fs", chat: "2", thread: "t" })).toBe(
        "s",
      );
      expect(
        (await inbox.history("s", { limit: 5 })).map((e) => e.text),
      ).toEqual(["q", "channel"]);
      // Which bridge each came through is filled in; the agent's own has none.
      expect(
        (await inbox.history("s", { limit: 5 })).map((e) => e.via),
      ).toEqual(["tg", undefined]);
      // What was read before does not come back as waiting.
      expect(await inbox.list("p")).toEqual([]);
      // What was taken is still known, and what was pending still goes out, as a reply.
      const again = await inbox.ingest({
        bridge: "tg",
        chat: "1",
        externalId: "501",
        author: P,
        body: { text: "q" },
      });
      expect(again.status).toBe("duplicate");
      const tg = scriptedBridge({ id: "tg" });
      expect(await inbox.sync([tg])).toEqual({
        sent: 1,
        retried: 0,
        failed: 0,
      });
      expect(tg.sent[0]?.part).toEqual({ text: "channel", replyTo: "501" });
      // Opened once more, there is nothing left to do.
      const later = createInbox({ store: await open() });
      expect((await later.stream("s"))?.bindings).toHaveLength(2);
      expect(await later.head()).toBe(2);
    },
  );
});

/** What 0.2.0 made: no `wiped_*`, and on Postgres 32-bit revs. */
const before = (p: string, pg: boolean) => [
  `DROP INDEX ${p}entry_kept`,
  `DROP INDEX ${p}entry_wiped`,
  `ALTER TABLE ${p}entry DROP COLUMN wiped_at`,
  `ALTER TABLE ${p}entry DROP COLUMN wiped_hash`,
  ...(pg
    ? ["entry", "rev", "consumer"].map(
        (t) => `ALTER TABLE ${p}${t} ALTER COLUMN rev TYPE INTEGER`,
      )
    : []),
];

describe("a database from before entries could be wiped", () => {
  let n = 0;
  type Open = (firstRev?: number) => Promise<InboxStore>;
  const dialects: Record<
    string,
    () => Promise<{ open: Open; age(): Promise<void> }>
  > = {
    sqlite: async () => {
      const file = join(mkdtempSync(join(tmpdir(), "bridges-")), "inbox.db");
      const open: Open = async (firstRev) =>
        createSqliteStore({
          db: new Database(file),
          ...(firstRev === undefined ? {} : { firstRev }),
        });
      return {
        open,
        async age() {
          const db = new Database(file);
          for (const s of before("inbox_", false)) db.exec(s);
          db.close();
        },
      };
    },
    pg: async () => {
      const prefix = `Aged${n++}_`;
      const open: Open = (firstRev) =>
        createPgStore({
          client: pglite,
          prefix,
          ...(firstRev === undefined ? {} : { firstRev }),
        });
      return {
        open,
        async age() {
          for (const s of before(prefix, true)) await pglite.query(s);
        },
      };
    },
  };

  test.each(Object.keys(dialects))(
    "%s: is migrated in place when opened",
    async (name) => {
      const { open, age } = await (
        dialects[name] as (typeof dialects)[keyof typeof dialects]
      )();
      const first = createInbox({ store: await open() });
      await first.saveStream(S);
      const say = { author: "a", body: { text: "one" } };
      await first.append("s", say, { deliver: [] });
      await age();
      // A record that is used goes on where it was.
      const [store] = await Promise.all([open(1_800_000_000_000), open()]);
      const inbox = createInbox({ store: store as InboxStore });
      expect((await inbox.kept()).map((k) => k.entry.body.text)).toEqual([
        "one",
      ]);
      expect(await inbox.wipe("s", 1)).toBe(true);
      const r = await inbox.append("s", say, { deliver: [] });
      expect(r.status === "added" && r.entry.rev).toBe(2);
    },
  );

  test.each(Object.keys(dialects))(
    "%s: an unused one takes a first rev",
    async (name) => {
      const { open, age } = await (
        dialects[name] as (typeof dialects)[keyof typeof dialects]
      )();
      await open();
      await age();
      const inbox = createInbox({ store: await open(1_800_000_000_000) });
      await inbox.saveStream(S);
      const r = await inbox.append("s", { author: "a", body: { text: "one" } });
      expect(r.status === "added" && r.entry.rev).toBe(1_800_000_000_000);
      // Opened again, it is used.
      const later = createInbox({ store: await open(1_900_000_000_000) });
      expect(await later.head()).toBe(1_800_000_000_000);
    },
  );
});

describe("a database from before entries could say how they wake", () => {
  let n = 0;
  const dialects: Record<
    string,
    () => Promise<{ open: () => Promise<InboxStore>; age(): Promise<void> }>
  > = {
    sqlite: async () => {
      const file = join(mkdtempSync(join(tmpdir(), "bridges-")), "inbox.db");
      return {
        open: async () => createSqliteStore({ db: new Database(file) }),
        async age() {
          const db = new Database(file);
          db.exec("ALTER TABLE inbox_entry DROP COLUMN wake");
          db.close();
        },
      };
    },
    pg: async () => {
      const prefix = `Woke${n++}_`;
      return {
        open: () => createPgStore({ client: pglite, prefix }),
        async age() {
          await pglite.query(`ALTER TABLE ${prefix}entry DROP COLUMN wake`);
        },
      };
    },
  };

  test.each(Object.keys(dialects))(
    "%s: is migrated in place when opened",
    async (name) => {
      const { open, age } = await (
        dialects[name] as (typeof dialects)[keyof typeof dialects]
      )();
      const first = createInbox({ store: await open() });
      await first.saveStream(S);
      await first.append("s", { author: "a", body: { text: "one" } });
      await age();
      const inbox = createInbox({ store: await open() });
      const r = await inbox.append("s", {
        author: "a",
        body: { text: "two" },
        wake: "auto",
      });
      expect(r.status).toBe("added");
      expect(
        (await inbox.history("s", { limit: 10 })).map((e) => [
          e.text,
          e.wake ?? null,
        ]),
      ).toEqual([
        ["one", null],
        ["two", "auto"],
      ]);
    },
  );
});

describe("what happens to a delivery while it is being sent", () => {
  /** A send of two parts that the test answers. */
  const slow = async (text = `${"x".repeat(10)} ${"y".repeat(10)}`) => {
    const s = await setup();
    await s.inbox.append("s", { author: "a", body: { text } });
    const answers: ((fail?: Error) => void)[] = [];
    const tg = {
      id: "tg",
      limits: { maxChars: 12 },
      send: (_t: unknown, _p: unknown, { key }: { key: string }) =>
        new Promise<{ externalId: string }>((ok, no) =>
          answers.push((fail) => (fail ? no(fail) : ok({ externalId: key }))),
        ),
    };
    const going = s.inbox.sync([tg]);
    const asked = async (n: number) => {
      while (answers.length < n) await tick();
    };
    await asked(1);
    const states = async () =>
      (await s.inbox.kept()).flatMap((k) =>
        k.deliveries.map((d) => [d.state, d.externalIds.length, d.reason]),
      );
    return { ...s, answers, asked, going, states };
  };

  test("unbound: the rest is not sent, and it stays failed", async () => {
    const { inbox, answers, going, states } = await slow();
    await inbox.unbind("tg", "gone");
    answers[0]?.();
    expect(await going).toEqual({ sent: 0, retried: 0, failed: 0 });
    expect(answers).toHaveLength(1);
    expect(await states()).toEqual([["failed", 1, "gone"]]);
  });

  test("unbound, and the send fails: it is not put back to be tried again", async () => {
    const { inbox, answers, going, states } = await slow();
    await inbox.unbind("tg", "gone");
    answers[0]?.(new Error("later"));
    expect(await going).toEqual({ sent: 0, retried: 0, failed: 0 });
    expect(await states()).toEqual([["failed", 0, "gone"]]);
  });

  test("unbound, but all of it got there: it was sent", async () => {
    const { inbox, answers, going, states } = await slow("short");
    await inbox.unbind("tg", "gone");
    answers[0]?.();
    expect((await going).sent).toBe(1);
    expect((await states())[0]?.slice(0, 2)).toEqual(["done", 1]);
  });

  test("its stream is removed: nothing of it comes back", async () => {
    const { inbox, answers, going } = await slow();
    await inbox.removeStream("s");
    answers[0]?.();
    expect(await going).toEqual({ sent: 0, retried: 0, failed: 0 });
    expect(await inbox.refs("s", 1)).toEqual([]);
    expect(await inbox.kept()).toEqual([]);
  });
});

test("a stream made again tells anew what was read", async () => {
  const { inbox } = await setup();
  const tg = scriptedBridge({ id: "tg", read: true });
  const hear = async (externalId: string) => {
    await inbox.ingest({
      bridge: "tg",
      chat: "1",
      externalId,
      author: P,
      body: { text: externalId },
    });
    const seq = (await inbox.stream("s"))?.seq ?? 0;
    await inbox.seen("a", "s", seq);
    await inbox.sync([tg], { reader: "a" });
  };
  await hear("1");
  await hear("2");
  await inbox.removeStream("s");
  await inbox.saveStream(S);
  await hear("3");
  expect(tg.receipts.map((r) => r.externalId)).toEqual(["1", "2", "3"]);
});

test("a wiped entry is shown as such, and is not found by recall", async () => {
  const { inbox } = await setup();
  await inbox.append(
    "s",
    {
      author: "a",
      body: { text: "secret", attachments: [{ name: "f", uri: "u" }] },
    },
    { deliver: [] },
  );
  await inbox.wipe("s", 1);
  const [e] = await inbox.history("s", { limit: 1 });
  if (!e) throw new Error("no entry");
  expect(e).toMatchObject({ text: "", wiped: true });
  expect(e.attachments).toBeUndefined();
  expect(entryLine(e)).toContain("(no longer kept)");
  expect(inboxText().chat([e])).toContain("(no longer kept)");
  const archive = inboxArchive(inbox, {
    reader: "a",
    streams: async () => ["s"],
  });
  expect(await archive.messages("s")).toEqual([]);
  expect(await archive.get(e.ref)).toBeNull();
});
