/** An agent with a scripted bridge, contacts and the rules for other agents: for tests. */
import {
  createInbox,
  createMemoryStore,
  type Inbox,
  type Member,
} from "@rien7/agent-inbox";
import {
  type ScriptedBridgeOptions,
  scriptedBridge,
} from "@rien7/agent-inbox/testing";
import { type AgentOptions, createAgent, memoryKv } from "../src/index.ts";
import {
  type AgentPeersOptions,
  agentPeers,
} from "../src/plugins/agent-peers.ts";
import { type Contact, contacts } from "../src/plugins/contacts.ts";
import { scriptedAdapter } from "../src/testing.ts";

export const until = async (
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
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const OWNER = { id: "owner", kind: "person" as const };
/** The owner, met only in the record. */
export const OWN: Contact = {
  name: "owner",
  description: "whom it works for",
  kind: "person",
  identities: [],
};
export const BOB: Contact = {
  name: "bob",
  description: "reviews drafts",
  kind: "agent",
  identities: [{ bridge: "x", id: "b-1" }],
  reach: { bridge: "x", target: { chat: "c1" } },
};
/** The stream of bob's chat. */
export const STREAM = "contact:x:c1";

let messages = 0;

export interface RigOptions {
  contacts?: readonly Contact[];
  peers?: AgentPeersOptions;
  bridge?: ScriptedBridgeOptions;
  inbox?: Inbox;
  store?: ReturnType<typeof memoryKv>;
  /** The bridge of a rig before this one (a restart). */
  x?: ReturnType<typeof scriptedBridge>;
  /** Made members of bob's stream, to look on. */
  people?: readonly Member[];
  agent?: Partial<AgentOptions>;
}

export async function rig(o: RigOptions = {}) {
  const {
    inbox = createInbox({ store: createMemoryStore() }),
    store = memoryKv(),
    x = scriptedBridge({ id: "x", connect: true, ...o.bridge }),
  } = o;
  const book = contacts({ contacts: o.contacts ?? [BOB, OWN] });
  const peers = agentPeers(o.peers);
  const runtime = scriptedAdapter();
  const agent = await createAgent({
    id: "a",
    inbox,
    runtime,
    store,
    bridges: [x],
    plugins: [book, peers],
    wake: { quietMs: 1, maxWaitMs: 5 },
    run: { noticeMs: 2, tickMs: 0 },
    ...o.agent,
  });
  await agent.start();
  if (o.people) {
    const st = await inbox.stream(STREAM);
    if (!st) throw new Error("no stream for bob");
    const more = o.people.filter((p) => !st.members.some((m) => m.id === p.id));
    await inbox.saveStream({ ...st, members: [...st.members, ...more] });
  }
  const c = runtime.conversations.get("agent:a");
  if (!c) throw new Error("not attached");
  /** Someone writes in the bridge's chat, by the platform's id; bob unless said otherwise. */
  const say = (
    text: string,
    from: {
      id?: string;
      kind?: Contact["kind"];
      name?: string;
      chat?: string;
    } = {},
  ) =>
    x.say({
      chat: from.chat ?? "c1",
      externalId: `m${++messages}`,
      author: {
        id: from.id ?? "b-1",
        kind: from.kind ?? "agent",
        ...(from.name === undefined ? {} : { name: from.name }),
      },
      body: { text },
    });
  const active = (what = "a turn") =>
    until(() => agent.run.current()?.state === "active", what);
  const end = async () => {
    c.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => agent.run.current() === null, "idle");
  };
  /** `text` from bob, and the turn it wakes, to its end. */
  const round = async (text = "hm") => {
    await say(text);
    await active(`turn: ${text}`);
    const reason = agent.run.current()?.reason;
    await end();
    return reason;
  };
  /** The owner writes in the record. */
  const owner = (stream: string, text: string) =>
    inbox.append(stream, { author: "owner", body: { text } }, { basis: null });
  /** A turn of the agent's own, to call its tools in. */
  const inTurn = async (f: () => Promise<void>) => {
    await inbox.saveStream({
      id: "home",
      kind: "chat",
      members: [OWNER, { id: "a", kind: "agent" }],
      bindings: [],
    });
    await owner("home", "go");
    await active();
    await f();
    await end();
  };
  const events = async () =>
    (await inbox.history(STREAM, { limit: 200 }))
      .filter((e) => e.kind === "event")
      .map((e) => [e.author.id, (e.data as { budget: string }).budget]);
  return {
    inbox,
    store,
    x,
    book,
    peers,
    agent,
    c,
    say,
    active,
    end,
    round,
    owner,
    inTurn,
    events,
  };
}
