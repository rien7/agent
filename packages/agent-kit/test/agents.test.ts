/**
 * Two agents, each the other's bridge: `asker` speaks the protocol to
 * `helper`, which serves it over its own inbox. Each has its own record,
 * its own store and its own contacts; between them are only requests.
 */

import { expect, test } from "bun:test";
import {
  type Peer,
  protocolBridge,
  serveBridge,
} from "@rien7/agent-bridges/protocol";
import {
  createInbox,
  createMemoryStore,
  type Inbox,
  inboxDefaults,
  type Stream,
  type StreamState,
} from "@rien7/agent-inbox";
import type { Bridge } from "@rien7/agent-inbox/bridges";
import { createAgent, memoryKv } from "../src/index.ts";
import { agentPeers } from "../src/plugins/agent-peers.ts";
import { type Contact, contacts } from "../src/plugins/contacts.ts";
import { scriptedAdapter } from "../src/testing.ts";

const until = async (
  cond: () => boolean | Promise<boolean>,
  what: string,
  ms = 4_000,
) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 3));
  }
};

const OWNER = { id: "owner", kind: "person" as const };
const OWN: Contact = {
  name: "owner",
  description: "whom it works for",
  kind: "person",
  identities: [],
};
const HOME: Stream = {
  id: "home",
  kind: "chat",
  members: [OWNER],
  bindings: [],
};

/** An agent on a scripted runtime, which answers each turn the way `answer` says. */
async function agentOf(
  id: string,
  inbox: Inbox,
  o: { bridge: Bridge; contact: Contact; limit: number },
  answer: (turn: {
    streams: readonly string[];
    call: (name: string, input: unknown) => Promise<unknown>;
  }) => Promise<void>,
) {
  const peers = agentPeers({ limit: o.limit });
  const book = contacts({ contacts: [o.contact, OWN] });
  const runtime = scriptedAdapter();
  const agent = await createAgent({
    id,
    inbox,
    runtime,
    store: memoryKv(),
    bridges: [o.bridge],
    bridging: { reconnectMs: [5] },
    plugins: [book, peers],
    wake: { quietMs: 1, maxWaitMs: 5 },
    run: { noticeMs: 2, tickMs: 0 },
  });
  await agent.start();
  const reasons: string[] = [];
  const errors: unknown[] = [];
  let handled = "";
  const play = setInterval(() => {
    const turn = agent.run.current();
    if (turn?.state !== "active" || turn.id === handled) return;
    handled = turn.id;
    reasons.push(turn.reason);
    void answer({
      streams: turn.focus,
      call: async (name, input) => {
        const out = await agent.call(name, input);
        if (!out.result.ok) throw new Error(JSON.stringify(out.result.error));
        return out.result.value;
      },
    })
      .catch((e) => errors.push(e))
      .finally(() =>
        runtime.conversations
          .get(`agent:${id}`)
          ?.driver.emit({ kind: "turn_ended", outcome: "completed" }),
      );
  }, 2);
  const sending = setInterval(
    () => void agent.sync().catch((e) => errors.push(e)),
    5,
  );
  return {
    inbox,
    peers,
    agent,
    reasons,
    errors,
    /** The conversation with the other: its stream, and what was said there. */
    async talk() {
      const [st] = (await inbox.streams(id)).filter((s) => s.id !== "home");
      const said = st ? await inbox.history(st.id, { limit: 200 }) : [];
      return {
        id: st?.id ?? "",
        said: said
          .filter((e) => e.kind === "message")
          .map((e) => [e.author.id, e.text]),
        events: said.filter((e) => e.kind === "event").map((e) => e.data),
      };
    },
    async close() {
      clearInterval(play);
      clearInterval(sending);
      await agent.close();
    },
  };
}

/** `asker` and `helper`; `limit`: turns before a conversation waits for a person. */
async function pair(o: { limit: number; helperSays: (n: number) => string }) {
  const there = createInbox({ store: createMemoryStore() });
  const ASKER: Peer = { id: "asker", kind: "agent" };
  const served = serveBridge({
    inbox: there,
    self: { id: "helper", kind: "agent" },
    peer: (token) => (token === "from-asker" ? ASKER : null),
    open: (from, to, { chat, title }) =>
      to === "helper"
        ? {
            id: `with-asker-${chat}`,
            kind: "contact",
            ...(title === undefined ? {} : { title }),
            members: [{ id: "helper", kind: "agent" }, from, OWNER],
            bindings: [],
          }
        : null,
    everyMs: 20,
  });
  /** The other agent: the same id on the bridge as here. */
  const contact = (name: string, bridge: string): Contact => ({
    name,
    description: "another agent",
    kind: "agent",
    identities: [{ bridge, id: name }],
    reach: { bridge, peer: name },
  });
  let replies = 0;
  const helper = await agentOf(
    "helper",
    there,
    {
      bridge: served.bridge(ASKER),
      contact: contact("asker", "asker"),
      limit: o.limit,
    },
    async ({ streams, call }) => {
      for (const target of streams)
        await call("message_post", { target, text: o.helperSays(++replies) });
    },
  );

  /** The line between them: requests go through while it is up. */
  const line = { up: true, requests: [] as string[] };
  const wire: Bridge = await protocolBridge({
    id: "far",
    url: "http://helper.test",
    token: "from-asker",
    member: { id: "helper" },
    fetch: async (r) => {
      if (!line.up) throw new Error("the line is down");
      line.requests.push(`${r.method} ${new URL(r.url).pathname}`);
      return served.fetch(r);
    },
  });
  const here = createInbox({ store: createMemoryStore(), backoff: [5] });
  await here.saveStream({
    ...HOME,
    members: [OWNER, { id: "asker", kind: "agent" }],
  });
  let asked = 0;
  const asker = await agentOf(
    "asker",
    here,
    { bridge: wire, contact: contact("helper", "far"), limit: o.limit },
    async ({ streams, call }) => {
      for (const target of streams)
        if (target === "home") {
          await call("contact_send", {
            contact: "helper",
            text: "is it done?",
            title: "The job",
          });
          await call("message_post", { target, text: "I asked" });
        } else if (o.limit < 10)
          await call("message_post", { target, text: `and? (${++asked})` });
    },
  );
  const go = () =>
    here.append(
      "home",
      { author: "owner", body: { text: "ask helper" } },
      { basis: null },
    );
  return {
    asker,
    helper,
    served,
    line,
    go,
    async close() {
      await asker.close();
      await helper.close();
      served.close();
      expect([asker.errors, helper.errors]).toEqual([[], []]);
    },
  };
}

test("two agents are each other's bridge: one asks, the other answers, and each keeps the whole conversation", async () => {
  const p = await pair({ limit: 50, helperSays: () => "yes, it is" });
  const { asker, helper, line, served } = p;
  await p.go();
  await until(async () => (await asker.talk()).said.length === 2, "an answer");
  await until(() => asker.reasons.length === 2, "the answer wakes asker");
  const said = [
    ["asker", `${inboxDefaults.agents.note}\n\nis it done?`],
    ["helper", "yes, it is"],
  ];
  expect((await asker.talk()).said).toEqual(said);
  expect((await helper.talk()).said).toEqual(said);
  // Each wakes as for an agent, not as for a person.
  expect(helper.reasons).toEqual(["agent"]);
  expect(asker.reasons[1]).toBe("agent");
  expect((await helper.inbox.stream((await helper.talk()).id))?.title).toBe(
    "The job",
  );
  // What each read shows at the other's.
  await until(
    async () =>
      (await asker.inbox.cursor("helper", (await asker.talk()).id)).seen >= 1,
    "the receipt",
  );
  await until(
    async () =>
      (await helper.inbox.cursor("asker", (await helper.talk()).id)).seen >= 2,
    "the receipt back",
  );
  expect(line.requests).toContain("POST /chats");

  // The line goes down: both write meanwhile, and nothing is lost or doubled.
  line.up = false;
  served.close();
  const post = async (who: typeof asker, id: string, text: string) =>
    who.inbox.append(
      (await who.talk()).id,
      { author: id, body: { text } },
      { basis: null },
    );
  await post(helper, "helper", "one more thing");
  await post(asker, "asker", "thanks");
  await new Promise((r) => setTimeout(r, 30));
  expect((await asker.talk()).said).toHaveLength(3);
  line.up = true;
  // Helper answers the thanks too.
  const texts = async (who: typeof asker) =>
    (await who.talk()).said.map(([, t]) => t).sort();
  await until(
    async () =>
      (await texts(asker)).length === 5 && (await texts(helper)).length === 5,
    "both caught up",
  );
  expect(await texts(asker)).toEqual(await texts(helper));
  expect(await texts(asker)).toEqual(
    [
      said[0]?.[1] as string,
      "yes, it is",
      "one more thing",
      "thanks",
      "yes, it is",
    ].sort(),
  );
  await p.close();
});

test("two agents that always answer stop: the budget parks the conversation until a person looks", async () => {
  const p = await pair({ limit: 3, helperSays: (n) => `still busy (${n})` });
  const { asker, helper } = p;
  await p.go();
  const usage = () => [
    asker.peers.usage("helper")?.parked,
    helper.peers.usage("asker")?.parked,
  ];
  await until(() => usage().includes(true), "parked");
  const settled = async () => [
    (await asker.talk()).said.length,
    (await helper.talk()).said.length,
  ];
  // It ends: nothing more is said.
  let last = "";
  await until(async () => {
    const now = JSON.stringify(await settled());
    const same = now === last;
    last = now;
    await new Promise((r) => setTimeout(r, 60));
    return same;
  }, "quiet");
  const quiet = await settled();
  expect(quiet[0]).toBe(quiet[1] as number);
  expect(quiet[0]).toBeLessThanOrEqual(8);
  await new Promise((r) => setTimeout(r, 60));
  expect(await settled()).toEqual(quiet);

  // The one that waits says so, and goes on once its person has looked.
  const lastSaid = (await asker.talk()).said.at(-1)?.[0];
  const waits = lastSaid === "helper" ? asker : helper;
  const { id, events } = await waits.talk();
  expect(events).toContainEqual(
    expect.objectContaining({ budget: "parked", limit: 3 }),
  );
  const st = (await waits.inbox.stream(id)) as StreamState;
  // Asker's owner is not in the conversation asker opened, until the host lets them in.
  if (!st.members.some((m) => m.id === "owner"))
    await waits.inbox.saveStream({ ...st, members: [...st.members, OWNER] });
  await waits.inbox.seen("owner", id, st.seq);
  await until(
    async () => ((await settled())[0] ?? 0) > (quiet[0] ?? 0),
    "it goes on",
  );
  await p.close();
});
