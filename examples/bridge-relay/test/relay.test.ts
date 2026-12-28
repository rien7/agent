import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { protocolBridge } from "@rien7/agent-bridges/protocol";
import {
  createInbox,
  createMemoryStore,
  createSqliteStore,
} from "@rien7/agent-inbox";
import type { BridgeError } from "@rien7/agent-inbox/bridges";
import { createRelay, type RelayMember } from "../src/relay.ts";

const until = async (cond: () => Promise<boolean>, what: string) => {
  const end = Date.now() + 2_000;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 3));
  }
};

const MEMBERS: RelayMember[] = [
  { id: "ann", token: "t-ann" },
  { id: "ben", token: "t-ben", name: "Ben" },
  { id: "cat", token: "t-cat", reaches: ["ann"] },
];

/** An agent's side: its own record, and the relay as its bridge. */
async function side(
  id: string,
  relay: () => { fetch(r: Request): Promise<Response> },
) {
  const inbox = createInbox({
    store: createMemoryStore(),
    // Conversations others start need somewhere to go.
    route: ({ chat }) => ({
      id: chat,
      kind: "chat",
      members: [{ id, kind: "agent" }],
      bindings: [],
    }),
  });
  const bridge = await protocolBridge({
    id: "relay",
    url: "http://relay.test",
    token: `t-${id}`,
    fetch: (r) => relay().fetch(r),
  });
  const place = new Map<string, unknown>();
  const connect = () => {
    const ctrl = new AbortController();
    const ended = bridge.connect?.(
      inbox.port("relay", {
        kv: {
          get: async (k) => place.get(k),
          set: async (k, v) => void place.set(k, v),
        },
      }),
      ctrl.signal,
    );
    return async () => {
      ctrl.abort();
      await ended;
    };
  };
  const said = async (chat: string) =>
    (await inbox.history(chat, { limit: 50 })).map((e) => [
      e.author.id,
      e.text,
    ]);
  const say = async (chat: string, text: string) => {
    await inbox.append(chat, { author: id, body: { text } }, { basis: null });
    return inbox.sync([bridge]);
  };
  const open = async (peer: string) => {
    const target = await bridge.open?.(peer);
    if (!target) throw new Error("no open");
    await inbox.saveStream({
      id: target.chat,
      kind: "chat",
      members: [{ id, kind: "agent" }],
      bindings: [{ bridge: "relay", ...target }],
    });
    return target.chat;
  };
  /** All of a chat is read, and the other end is told. */
  const read = async (chat: string) => {
    await inbox.read(id, chat);
    await inbox.sync([bridge], { reader: id });
  };
  const seen = async (who: string, chat: string) =>
    (await inbox.cursor(who, chat)).seen;
  return { connect, said, say, open, read, seen, place, inbox };
}

test("what is said to someone who is away waits for them, also over a restart of the relay", async () => {
  const db = new Database(":memory:");
  const start = () =>
    createRelay({ members: MEMBERS, store: createSqliteStore({ db }) });
  let relay = start();
  const ann = await side("ann", () => relay);
  const ben = await side("ben", () => relay);
  const cat = await side("cat", () => relay);

  const chat = await ann.open("ben");
  expect((await ann.say(chat, "are you there?")).sent).toBe(1);
  await ann.say(chat, "no hurry");
  relay.close();
  relay = start();

  // Ben comes online, finds both, and answers; Ann is away by now.
  const benOff = ben.connect();
  await until(async () => (await ben.said(chat)).length === 2, "both");
  await ben.say(chat, "here now");
  await benOff();
  const annOff = ann.connect();
  await until(async () => (await ann.said(chat)).length === 3, "the answer");
  await annOff();
  const all = (me: string) => [
    [me === "ann" ? "ann" : "relay/ann", "are you there?"],
    [me === "ann" ? "ann" : "relay/ann", "no hurry"],
    [me === "ben" ? "ben" : "relay/ben", "here now"],
  ];
  expect(await ann.said(chat)).toEqual(all("ann"));
  expect(await ben.said(chat)).toEqual(all("ben"));

  // Who is not in it hears nothing of it.
  const catOff = cat.connect();
  await until(async () => Number(cat.place.get("after")) >= 3, "the end");
  await catOff();
  expect(await cat.said(chat)).toEqual([]);
  relay.close();
});

test("what one read shows at the other's, through the relay", async () => {
  const relay = createRelay({ members: MEMBERS });
  const ann = await side("ann", () => relay);
  const ben = await side("ben", () => relay);
  const chat = await ann.open("ben");
  await ann.say(chat, "read this");
  const benOff = ben.connect();
  await until(async () => (await ben.said(chat)).length === 1, "the message");
  await ben.say(chat, "will do");
  const annOff = ann.connect();
  await until(async () => (await ann.said(chat)).length === 2, "the answer");
  expect(await ann.seen("relay/ben", chat)).toBe(0);
  await ben.read(chat);
  await until(
    async () => (await ann.seen("relay/ben", chat)) >= 1,
    "the receipt",
  );
  await Promise.all([annOff(), benOff()]);
  relay.close();
});

test("a conversation is started only with someone there, whom one may reach", async () => {
  const relay = createRelay({ members: MEMBERS });
  const cat = await side("cat", () => relay);
  await cat.open("ann");
  for (const peer of ["ben", "cat", "nobody"]) {
    const e = await cat.open(peer).catch((e) => e);
    expect((e as BridgeError).retryable).toBe(false);
  }
  expect(() =>
    createRelay({ members: [...MEMBERS, { id: "dan", token: "t-ann" }] }),
  ).toThrow("own id and token");
});
