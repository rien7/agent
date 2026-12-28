import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { BridgeKv } from "../src/bridges.ts";
import {
  createInbox,
  createMemoryStore,
  createPgStore,
  createSqliteStore,
  type InboxEvent,
  type InboxStore,
  type Stream,
} from "../src/index.ts";
import { scriptedBridge } from "../src/testing.ts";
import { bridgeContract } from "../src/testkit.ts";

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
          read: (id) => bridge.read(target, id, "p"),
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
  const pglite = new PGlite();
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
