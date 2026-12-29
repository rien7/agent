import { describe, expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore,
  type Inbox,
  type Member,
  type Stream,
} from "@rien7/agent-inbox";
import type { BridgeKv } from "@rien7/agent-inbox/bridges";
import {
  type ActivitySource,
  bridgesDefaults,
  type PeerActivity,
  type ProtocolBridge,
  peerAskOf,
  protocolBridge,
  type ServeBridgeOptions,
  type SourceActivity,
  serveBridge,
  type WireAsk,
  type WireEvent,
} from "../src/protocol/index.ts";
import { type Frame, frames, readEvent } from "../src/protocol/wire.ts";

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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const SELF: Member = { id: "there", kind: "agent", name: "There" };
const PEER: Member = { id: "here", kind: "person", name: "Here" };
const OTHER: Member = { id: "other", kind: "agent" };
const WORKER: Member = { id: "worker", kind: "agent" };
const T0 = Date.parse("2026-01-02T03:04:05.000Z");
const AT = "2026-01-02T03:04:05.000Z";
const stream = (id: string, chat: string, ...members: Member[]): Stream => ({
  id,
  kind: "chat",
  members,
  bindings: [
    { bridge: "here", chat },
    { bridge: "other", chat },
  ],
});

type Turn = NonNullable<SourceActivity["turn"]>;
const turnOn = (...focus: string[]): Turn => ({
  id: "t1",
  focus,
  state: "active",
  startedAt: T0,
});

/** An agent whose snapshot the test writes. */
function scripted(agent = "there") {
  const listeners = new Set<(e: { kind: string }) => void>();
  let now: SourceActivity = {
    agent,
    turn: null,
    held: [],
    approvals: [],
    calls: [],
    work: [],
    workers: [],
  };
  const source: ActivitySource = {
    activity: () => structuredClone(now),
    on(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
  return {
    source,
    listeners,
    /** The snapshot changes, then it is said. */
    set(change: Partial<SourceActivity>, event: object = { kind: "changed" }) {
      now = { ...now, ...change };
      for (const l of [...listeners]) l(event as { kind: string });
    },
  };
}

async function serving(o: Partial<ServeBridgeOptions> = {}) {
  const inbox = o.inbox ?? createInbox({ store: createMemoryStore() });
  await inbox.saveStream(stream("s", "c1", SELF, PEER));
  await inbox.saveStream(stream("s2", "c2", SELF, OTHER));
  const served = serveBridge({
    self: SELF,
    peer: (token) => ({ here: PEER, other: OTHER })[token] ?? null,
    everyMs: 20,
    activity: true,
    ...o,
    inbox,
  });
  const agent = scripted();
  const unfollow = served.follow(agent.source);
  const ask = (path: string, body?: unknown, token = "here") =>
    served.fetch(
      new Request(`http://there.test${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: `Bearer ${token}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  /** A peer's message, by its key. */
  const write = async (key: string, chat = "c1", token = "here") =>
    expect(
      (await ask("/messages", { chat, key, text: key }, token)).status,
    ).toBe(200);
  /** The event stream as it comes: what any client reads, ours or not. */
  async function listen(token = "here", after = 0) {
    const res = await ask(`/events?after=${after}`, undefined, token);
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const all: Frame[] = [];
    const next = frames();
    const decoder = new TextDecoder();
    void (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        all.push(...next(decoder.decode(value, { stream: true })));
      }
    })();
    const events = () =>
      all.flatMap((f) =>
        f.data === undefined ? [] : [JSON.parse(f.data) as WireEvent],
      );
    const activity = () =>
      events().flatMap((e) => (e.type === "activity" ? [e] : []));
    return {
      frames: all,
      events,
      activity,
      last: () => activity().at(-1),
      /** Until the last activity is this, but for who and where. */
      says: (want: object) =>
        until(
          () => {
            const {
              type: _,
              chat: __,
              by: ___,
              ...is
            } = activity().at(-1) ?? {};
            return activity().length > 0 && Bun.deepEquals(is, want);
          },
          `${JSON.stringify(want)}, not ${JSON.stringify(activity().at(-1))}`,
        ),
      stop: () => reader.cancel(),
    };
  }
  return { inbox, served, agent, unfollow, ask, write, listen };
}

/** Our client on that, with a record of its own. */
async function connected(
  served: { fetch(r: Request): Promise<Response> },
  token = "here",
  onError: (e: unknown) => void = () => undefined,
) {
  const bridge = await protocolBridge({
    id: "there",
    url: "http://there.test",
    token,
    onError,
    fetch: (r) => served.fetch(r),
  });
  const inbox = createInbox({ store: createMemoryStore() });
  await inbox.saveStream({
    id: "h",
    kind: "chat",
    members: [{ id: "me", kind: "person" }],
    bindings: [{ bridge: "there", chat: "c1" }],
  });
  const place = new Map<string, unknown>();
  const kv: BridgeKv = {
    get: async (k) => place.get(k),
    set: async (k, v) => void place.set(k, v),
  };
  const heard: PeerActivity[] = [];
  bridge.on((a) => heard.push(a));
  const connect = () => {
    const ctrl = new AbortController();
    const ended = bridge.connect?.(
      inbox.port("there", { kv }),
      ctrl.signal,
    ) as Promise<void>;
    ended.catch(() => undefined);
    return async () => {
      ctrl.abort();
      await ended;
    };
  };
  const send = async (text: string) => {
    const r = await inbox.append(
      "h",
      { author: "me", body: { text } },
      { basis: null },
    );
    if (r.status === "held") throw new Error("held");
    await inbox.sync([bridge]);
    return (await inbox.refs("h", r.entry.seq))[0]?.externalId as string;
  };
  return { bridge, inbox, heard, connect, send };
}

const record = async (inbox: Inbox, id: string) =>
  (await inbox.history(id, { limit: 50 })).map(
    ({ id: _, ref: __, at: ___, ...e }) => e,
  );

describe("what an agent is doing, on the wire", () => {
  test("each fact of the peer's chat, as the snapshot has it, and gone when it is over", async () => {
    const { agent, listen } = await serving();
    const l = await listen();
    // Said at once, also when it is nothing.
    await l.says({});
    expect(l.last()).toEqual({
      type: "activity",
      chat: "c1",
      by: { id: "there", kind: "agent", name: "There" },
    });
    agent.set({
      held: [{ stream: "s", by: "quiet_hours", until: T0 }],
    });
    await l.says({ held: { by: "quiet_hours", until: AT } });
    agent.set({ held: [{ stream: "s", by: "parked" }] });
    await l.says({ held: { by: "parked" } });
    agent.set({
      held: [],
      turn: turnOn("s"),
      calls: [
        // The runtime's own record of the kit's call: one call.
        {
          id: "r1",
          tool: "mcp__host__fetch",
          origin: "runtime",
          startedAt: T0,
        },
        {
          id: "k1",
          parent: "r1",
          tool: "fetch",
          title: "Fetch a page",
          origin: "kit",
          startedAt: T0,
          askedAt: T0,
        },
        { id: "r2", tool: "shell", origin: "runtime", startedAt: T0 },
      ],
      approvals: [
        { requestId: "q1", type: "permission", since: T0, turn: "t1" },
        { requestId: "q0", type: "permission", since: T0 },
      ],
      work: [
        {
          id: "j1",
          plugin: "jobs",
          title: "Build",
          status: "running",
          tool: "build",
          stream: "s",
          startedAt: T0,
          cancellable: true,
        },
        { id: "j2", plugin: "jobs", startedAt: T0 },
        { id: "j3", plugin: "crew", stream: "t", startedAt: T0 },
        {
          id: "j4",
          plugin: "crew",
          stream: "t",
          origin: "s",
          agent: "worker",
          startedAt: T0,
        },
      ],
    });
    await l.says({
      turn: { state: "active", since: AT },
      calls: [
        { tool: "fetch", title: "Fetch a page", since: AT, asked: AT },
        { tool: "shell", since: AT },
      ],
      approvals: [{ id: "q1", kind: "permission", since: AT }],
      work: [
        {
          id: "j1",
          plugin: "jobs",
          title: "Build",
          status: "running",
          tool: "build",
          since: AT,
          cancellable: true,
        },
        { id: "j4", plugin: "crew", agent: "worker", since: AT },
      ],
    });
    // Ours reads back exactly what was said.
    expect(readEvent(l.last())).toEqual(l.last() as WireEvent);
    agent.set({ calls: [], approvals: [], work: [] });
    await l.says({ turn: { state: "active", since: AT } });
    const turn = { ...turnOn("s"), state: "stopping" as const };
    agent.set(
      { turn },
      { kind: "stalled", turn, quietMs: 900_000, last: "model" },
    );
    await l.says({
      turn: { state: "stopping", since: AT, stalled: { quietMs: 900_000 } },
    });
    agent.set({ turn: null }, { kind: "turn_ended", end: {} });
    await l.says({});
    // Live: none of it has a cursor.
    expect(
      l.frames.filter((f) => f.id !== undefined && f.data !== undefined),
    ).toEqual([]);
    await l.stop();
  });

  test("nothing a call was given or gave crosses, whatever the snapshot has", async () => {
    const { agent, listen } = await serving();
    const l = await listen();
    const secret = { input: "hunter2", output: "hunter2", note: "hunter2" };
    agent.set({
      turn: { ...turnOn("s"), ...secret },
      calls: [
        { id: "1", tool: "x", origin: "kit", startedAt: T0, ...secret },
      ] as SourceActivity["calls"],
      approvals: [
        { requestId: "q", type: "p", since: T0, turn: "t1", ...secret },
      ],
      work: [
        { id: "w", plugin: "p", stream: "s", startedAt: T0, ...secret },
      ] as SourceActivity["work"],
    } as Partial<SourceActivity>);
    await until(() => l.last()?.work !== undefined, "it all");
    expect(JSON.stringify(l.events())).not.toContain("hunter2");
    await l.stop();
  });

  test("a peer hears of its own chats only, by agents that are in them", async () => {
    const { agent, listen, inbox, served } = await serving();
    // A peer that is an agent of this side too is not told of itself.
    const itself = scripted("other");
    itself.set({ turn: turnOn("s2") });
    served.follow(itself.source);
    await inbox.saveStream(stream("s3", "c3", SELF, WORKER, PEER));
    await inbox.saveStream(stream("left", "c9", SELF));
    const l = await listen();
    const o = await listen("other");
    const busy = (id: string) => ({
      tool: id,
      id,
      origin: "kit" as const,
      startedAt: T0,
    });
    agent.set({
      turn: turnOn("s2", "left"),
      calls: [busy("lead")],
      held: [{ stream: "s2", by: "burst" }],
      workers: [
        {
          agent: "worker",
          turn: turnOn("s3"),
          held: [],
          approvals: [],
          calls: [busy("own")],
        },
      ],
    });
    await o.says({
      turn: { state: "active", since: AT },
      calls: [{ tool: "lead", since: AT }],
      held: { by: "burst" },
    });
    await until(() => l.last()?.calls !== undefined, "the worker's");
    await sleep(40);
    expect(new Set(o.activity().map((e) => `${e.chat} ${e.by.id}`))).toEqual(
      new Set(["c2 there"]),
    );
    // Of the lead's turn elsewhere nothing is said, and the worker has its own.
    expect(l.activity().filter((e) => Object.keys(e).length > 3)).toEqual([
      {
        type: "activity",
        chat: "c3",
        by: WORKER,
        turn: { state: "active", since: AT },
        calls: [{ tool: "own", since: AT }],
      },
    ]);
    // The worker is gone, and nobody said so.
    agent.set({ workers: [] });
    await until(() => l.last()?.calls === undefined, "nothing of it");
    expect(l.last()).toEqual({ type: "activity", chat: "c3", by: WORKER });
    await l.stop();
    await o.stop();
  });

  test("off by default; a host shows each peer what it wants, and can take it back", async () => {
    const quiet = await serving({ activity: false });
    let share: boolean | ("turn" | "work")[] = ["turn", "work"];
    const some = await serving({
      activity: (p) => (p.id === "here" ? share : false),
    });
    const busy: Partial<SourceActivity> = {
      turn: turnOn("s", "s2"),
      calls: [{ id: "1", tool: "x", origin: "kit", startedAt: T0 }],
      work: [
        {
          id: "w",
          plugin: "jobs",
          tool: "build",
          title: "Build it",
          stream: "s",
          startedAt: T0,
        },
      ],
    };
    const none = await quiet.listen();
    const l = await some.listen();
    const o = await some.listen("other");
    quiet.agent.set(busy);
    some.agent.set(busy);
    await quiet.write("k");
    // The tool's name is not shown, also not by the job it began.
    await l.says({
      turn: { state: "active", since: AT },
      work: [{ id: "w", plugin: "jobs", since: AT }],
    });
    await sleep(40);
    expect([none.activity(), o.activity()]).toEqual([[], []]);
    const can = async (s: typeof some, token: string) =>
      (
        (await (await s.ask("/bridge", undefined, token)).json()) as {
          can: { activity?: boolean };
        }
      ).can.activity;
    expect([
      await can(quiet, "here"),
      await can(some, "here"),
      await can(some, "other"),
    ]).toEqual([undefined, true, undefined]);
    share = false;
    await l.says({});
    const said = l.activity().length;
    some.agent.set({ turn: null });
    await sleep(40);
    expect(l.activity()).toHaveLength(said);
    for (const x of [none, l, o]) await x.stop();
  });

  test("connected again, it is said again; not followed any more, it is over", async () => {
    const { agent, listen, unfollow } = await serving();
    agent.set({ turn: turnOn("s") });
    const is = { turn: { state: "active", since: AT } };
    for (let i = 0; i < 2; i++) {
      const l = await listen();
      await l.says(is);
      expect(l.activity()).toHaveLength(1);
      await l.stop();
    }
    const l = await listen();
    await l.says(is);
    unfollow();
    await l.says({});
    expect(agent.listeners.size).toBe(0);
    await l.stop();
  });

  test("the same is not said twice", async () => {
    const { agent, listen, inbox } = await serving();
    const l = await listen();
    agent.set({ turn: turnOn("s") });
    await l.says({ turn: { state: "active", since: AT } });
    const n = l.activity().length;
    for (let i = 0; i < 5; i++) agent.set({});
    await inbox.append("s", { author: "there", body: { text: "hi" } });
    await sleep(60);
    expect(l.activity()).toHaveLength(n);
    await l.stop();
  });
});

describe("what it holds on to, and what it cannot break", () => {
  const stalledTurn = {
    ...turnOn("s"),
    state: "stopping" as const,
  };
  const worker = (turn: Turn): SourceActivity => ({
    agent: "worker",
    turn,
    held: [],
    approvals: [],
  });

  test("closing lets go of the agents followed; so does unfollowing, with what was noted of their workers", async () => {
    const { agent, served, inbox, unfollow, listen } = await serving();
    await inbox.saveStream(stream("s", "c1", WORKER, PEER));
    const stalled = {
      turn: { state: "stopping", since: AT, stalled: { quietMs: 9 } },
    };
    agent.set(
      { workers: [worker(stalledTurn)] },
      {
        kind: "worker",
        agent: "worker",
        event: { kind: "stalled", turn: stalledTurn, quietMs: 9 },
      },
    );
    const l = await listen();
    await l.says(stalled);
    unfollow();
    await l.says({});
    served.follow(agent.source);
    await l.says({ turn: { state: "stopping", since: AT } });
    expect(agent.listeners.size).toBe(1);
    served.close();
    expect(agent.listeners.size).toBe(0);
  });

  test("a hook that throws stops no message; it is heard of once, and asked again", async () => {
    let down = true;
    const errors: unknown[] = [];
    const s = await serving({
      activity: async () => {
        if (down) throw new Error("down");
        return true;
      },
      onError: (e) => errors.push(e),
    });
    const about = await s.ask("/bridge");
    expect(about.status).toBe(200);
    // A peer hears this once: it may be told later.
    expect(((await about.json()) as { can: object }).can).toMatchObject({
      activity: true,
    });
    s.agent.set({ turn: turnOn("s") });
    const l = await s.listen();
    const got = () =>
      l.events().flatMap((e) => (e.type === "message" ? [e.text] : []));
    for (const text of ["one", "two"]) {
      await s.inbox.append("s", { author: "there", body: { text } });
      await until(() => got().at(-1) === text, text);
    }
    await sleep(50);
    expect([l.activity(), errors.length]).toEqual([[], 1]);
    down = false;
    await l.says({ turn: { state: "active", since: AT } });
    down = true;
    await l.says({});
    expect(errors).toHaveLength(2);
    await l.stop();
  });

  test("neither does one that never answers, nor an agent whose snapshot fails", async () => {
    const hangs = await serving({ activity: () => new Promise(() => {}) });
    const errors: unknown[] = [];
    const fails = await serving({ onError: (e) => errors.push(e) });
    let broken = false;
    fails.served.follow({
      activity: () => {
        if (broken) throw new Error("no snapshot");
        return { agent: "x", turn: null, held: [], approvals: [] };
      },
      on: () => () => undefined,
    });
    broken = true;
    for (const s of [hangs, fails]) {
      const l = await s.listen();
      await s.inbox.append("s", { author: "there", body: { text: "hi" } });
      await until(() => l.events().some((e) => e.type === "message"), "it");
      await l.stop();
    }
    expect(errors.length).toBeGreaterThan(0);
  });

  test("a change that is none to the peer sends nothing, and without `messages` no history is read", async () => {
    const real = createInbox({ store: createMemoryStore() });
    let reads = 0;
    const inbox: Inbox = {
      ...real,
      history: (...a) => {
        reads++;
        return real.history(...a);
      },
    };
    const s = await serving({ inbox, activity: ["turn", "calls"] });
    const l = await s.listen();
    s.agent.set({ turn: turnOn("s") });
    await l.says({ turn: { state: "active", since: AT } });
    const frames_ = l.frames.length;
    for (let i = 0; i < 20; i++) {
      s.agent.set({ turn: { ...turnOn("s", "s2") } });
      await sleep(1);
    }
    await sleep(40);
    expect([l.frames.length - frames_, reads]).toEqual([0, 0]);
    await l.stop();
  });

  test("a call made for another chat is not told here; one that names none is", async () => {
    const s = await serving();
    const l = await s.listen();
    const o = await s.listen("other");
    const at = { startedAt: T0 };
    s.agent.set({
      turn: turnOn("s", "s2"),
      calls: [
        { id: "r", tool: "mcp__host__a", origin: "runtime", ...at },
        { id: "a", parent: "r", tool: "a", origin: "kit", stream: "s", ...at },
        { id: "b", tool: "b", origin: "kit", stream: "s2", ...at },
        { id: "c", tool: "shell", origin: "runtime", ...at },
      ],
    });
    const turn = { state: "active", since: AT };
    const calls = (...tools: string[]) =>
      tools.map((tool) => ({ tool, since: AT }));
    await l.says({ turn, calls: calls("a", "shell") });
    await o.says({ turn, calls: calls("b", "shell") });
    await l.stop();
    await o.stop();
  });
});

describe("what became of a peer's message", () => {
  test("unread, told, shown and steered; once the turn is over only the receipt", async () => {
    const { agent, listen, inbox, write } = await serving();
    const l = await listen();
    await write("one");
    await l.says({ messages: [{ id: "one", state: "unread" }] });
    agent.set({ held: [{ stream: "s", by: "burst" }] });
    await l.says({
      held: { by: "burst" },
      messages: [{ id: "one", state: "unread" }],
    });
    // A turn begins with it.
    await inbox.seen("there", "s", 1);
    const read = [{ stream: "s", from: 1, to: 1 }];
    const turn = turnOn("s");
    agent.set({ held: [], turn: { ...turn, read } });
    const running = { turn: { state: "active", since: AT } };
    await l.says({ ...running, messages: [{ id: "one", state: "shown" }] });
    // One comes meanwhile, and the agent is told of it.
    await write("two");
    await l.says({
      ...running,
      messages: [
        { id: "one", state: "shown" },
        { id: "two", state: "unread" },
      ],
    });
    await inbox.tell("there", "s", 2);
    agent.set({}, { kind: "notice", turn, streams: ["s"], steered: true });
    await l.says({
      ...running,
      messages: [
        { id: "one", state: "shown" },
        { id: "two", state: "told" },
      ],
    });
    // Or it is put into the turn as it is.
    await inbox.seen("there", "s", 2);
    agent.set(
      { turn: { ...turn, read: [{ stream: "s", from: 1, to: 2 }] } },
      {
        kind: "notice",
        turn,
        streams: ["s"],
        steered: true,
        read: [{ stream: "s", from: 2, to: 2 }],
      },
    );
    await l.says({
      ...running,
      messages: [
        { id: "one", state: "shown" },
        { id: "two", state: "steered" },
      ],
    });
    // Also for one that connects only now.
    const late = await listen();
    await late.says({
      ...running,
      messages: [
        { id: "one", state: "shown" },
        { id: "two", state: "steered" },
      ],
    });
    await late.stop();
    agent.set({ turn: null }, { kind: "turn_ended", end: {} });
    await l.says({});
    expect(
      l.events().flatMap((e) => (e.type === "read" ? [e.id] : [])),
    ).toEqual(["one", "two"]);
    await l.stop();
  });

  test("of its own messages only, not those taken back, and only the newest", async () => {
    const { inbox, listen, write, ask } = await serving();
    await inbox.saveStream(stream("s", "c1", SELF, PEER, OTHER));
    await write("mine");
    await write("theirs", "c1", "other");
    await write("gone");
    await inbox.append(
      "s",
      { author: "here", kind: "retract", target: 3, body: { text: "" } },
      { basis: null },
    );
    const l = await listen();
    await l.says({ messages: [{ id: "mine", state: "unread" }] });
    const max = bridgesDefaults.protocolServer.messages;
    for (let i = 0; i < max; i++)
      await ask("/messages", { chat: "c1", key: `n${i}`, text: "x" });
    await until(
      () => l.last()?.messages?.at(-1)?.id === `n${max - 1}`,
      "the newest",
    );
    expect(l.last()?.messages?.length).toBeLessThanOrEqual(max);
    await l.stop();
  });
});

describe("the client", () => {
  test("a host reads what is going on, by who it is here; the record is as without it", async () => {
    const { agent, served, inbox } = await serving();
    const c = await connected(served);
    const plain = await serving({ activity: false });
    const p = await connected(plain.served);
    const stop = c.connect();
    const stopPlain = p.connect();
    const id = await c.send("hello");
    await p.send("hello");
    agent.set({ turn: turnOn("s") });
    const by = { id: "there", kind: "agent" as const, name: "There" };
    await until(
      () => c.bridge.activity()[0]?.turn !== undefined,
      "the turn, there",
    );
    expect(c.bridge.activity()).toEqual([
      {
        chat: "c1",
        by,
        turn: { state: "active", since: AT },
        messages: [{ id, state: "unread" }],
      },
    ]);
    // Its id is the one our record has for it.
    expect(
      (await c.inbox.find({ bridge: "there", chat: "c1", externalId: id }))
        ?.body.text,
    ).toBe("hello");
    expect(c.heard.at(-1)).toEqual(c.bridge.activity()[0] as PeerActivity);
    for (const i of [inbox, plain.inbox])
      await i.append(
        "s",
        { author: "there", body: { text: "hi" } },
        { basis: null },
      );
    await until(async () => (await record(p.inbox, "h")).length === 2, "plain");
    await until(async () => (await record(c.inbox, "h")).length === 2, "both");
    expect(await record(c.inbox, "h")).toEqual(await record(p.inbox, "h"));
    expect([p.heard, p.bridge.activity()]).toEqual([[], []]);
    await stopPlain();
    // Not connected, nothing is known of it; connected, it is said again.
    await stop();
    expect(c.bridge.activity()).toEqual([]);
    expect(c.heard.at(-1)).toEqual({ chat: "c1", by });
    const again = c.connect();
    await until(() => c.bridge.activity().length === 1, "said again");
    await again();
  });

  test("a client that does not know the new events and fields reads what it always did", async () => {
    const asks: ServeBridgeOptions["asks"] = {
      of: (e) =>
        e.body.data?.q
          ? { kind: "agent", title: "Q", options: [], mayAnswer: true }
          : undefined,
      reply: () => undefined,
      open: async () => true,
    };
    const say = async (s: Awaited<ReturnType<typeof serving>>) => {
      const l = await s.listen();
      await s.write("k");
      s.agent.set({ turn: turnOn("s") });
      await s.inbox.append(
        "s",
        { author: "there", body: { text: "Q", data: { q: 1 } } },
        { basis: null },
      );
      await s.inbox.seen("there", "s", 2);
      await until(
        () =>
          l.events().some((e) => e.type === "read") &&
          l.events().some((e) => e.type === "message"),
        "both",
      );
      await sleep(30);
      await l.stop();
      // What an old one does: other types are passed over, other fields not read.
      return l.frames.flatMap((f) => {
        // How often the place alone moves depends on what came together.
        if (f.data === undefined) return [];
        const { ask: _, at: __, ...e } = JSON.parse(f.data);
        if (e.type === "activity") {
          expect(f.id).toBeUndefined();
          return [];
        }
        // Ids of the serving side's own are random.
        return [{ ...f, data: { ...e, id: e.id === "k" ? "k" : "" } }];
      });
    };
    const old = await say(await serving({ activity: false }));
    const now = await say(await serving({ asks }));
    const sorted = (all: object[]) => all.map((x) => JSON.stringify(x)).sort();
    expect(sorted(now)).toEqual(sorted(old));
  });

  test("activity is taken only from a side that said it may tell, and is bounded", async () => {
    const max = bridgesDefaults.protocolClient;
    const by = (id: string) => ({ id, kind: "agent" });
    const turn = { state: "active" };
    const events = [
      ...Array.from({ length: max.activityAgents + 5 }, (_, i) => ({
        type: "activity",
        chat: "c1",
        by: by(`a${i}`),
        turn,
      })),
      // One that is known is still heard.
      {
        type: "activity",
        chat: "c1",
        by: by("a0"),
        calls: Array.from({ length: max.activityItems + 5 }, (_, i) => ({
          tool: `t${i}`,
        })),
        messages: Array.from({ length: max.activityItems + 5 }, (_, i) => ({
          id: `m${i}`,
          state: "unread",
        })),
      },
      ...Array.from({ length: max.activityChats + 5 }, (_, i) => ({
        type: "activity",
        chat: `x${i}`,
        by: by("a0"),
        turn,
      })),
    ];
    const taken = async (can: object) => {
      const bridge = await protocolBridge({
        id: "there",
        url: "http://there.test",
        token: "here",
        about: {
          protocol: 1,
          id: "there",
          kind: "agent",
          limits: { maxChars: 9, attachments: false },
          can: {
            edit: false,
            retract: false,
            read: false,
            open: false,
            events: true,
            ...can,
          },
        },
        fetch: async () =>
          new Response(
            new ReadableStream({
              start(c) {
                const all = [
                  ...events,
                  { type: "read", chat: "c1", id: "z", by: by("there") },
                ];
                c.enqueue(
                  new TextEncoder().encode(
                    all.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""),
                  ),
                );
              },
            }),
          ),
      });
      const ctrl = new AbortController();
      let through = false;
      const inbox = createInbox({ store: createMemoryStore() });
      const port = inbox.port("there", {
        kv: { get: async () => undefined, set: async () => undefined },
      });
      const ended = bridge.connect?.(
        {
          ...port,
          read: async () => {
            through = true;
          },
        },
        ctrl.signal,
      );
      await until(() => through, "all of it");
      const now = bridge.activity();
      ctrl.abort();
      await ended;
      return now;
    };
    expect(await taken({})).toEqual([]);
    const now = await taken({ activity: true });
    const here = now.filter((a) => a.chat === "c1");
    expect(here).toHaveLength(max.activityAgents);
    expect(new Set(now.map((a) => a.chat)).size).toBe(max.activityChats);
    const first = here.find((a) => a.by.id === "there/a0");
    expect([first?.calls?.length, first?.calls?.[0]?.tool]).toEqual([
      max.activityItems,
      "t0",
    ]);
    // Of messages the newest stay.
    expect([first?.messages?.length, first?.messages?.at(-1)?.id]).toEqual([
      max.activityItems,
      `m${max.activityItems + 4}`,
    ]);
  });

  test("what makes no sense is passed over, and a listener that throws stops nothing", async () => {
    const at = { type: "activity", chat: "c1", by: SELF };
    for (const bad of [
      { turn: { state: "dreaming" } },
      { turn: 1 },
      { calls: [{}] },
      { calls: "x" },
      { held: {} },
      { messages: [{ id: "1", state: "lost" }] },
      { turn: { state: "active", stalled: { quietMs: "long" } } },
    ])
      expect(() => readEvent({ ...at, ...bad })).toThrow();
    expect(readEvent({ ...at, more: 1, held: { by: "x", more: 1 } })).toEqual({
      ...at,
      held: { by: "x" },
    } as WireEvent);
    const { agent, served } = await serving();
    const c = await connected(served);
    c.bridge.on(() => {
      throw new Error("down");
    });
    const heard: PeerActivity[] = [];
    const off = c.bridge.on((a) => heard.push(a));
    const stop = c.connect();
    agent.set({ turn: turnOn("s") });
    await until(() => heard.length === 1, "heard");
    off();
    await stop();
    expect(heard).toHaveLength(1);
  });
});

describe("asks as data", () => {
  const ASK: WireAsk = {
    kind: "agent",
    title: "Which?",
    options: [
      { id: "1", label: "Red" },
      { id: "2", label: "Always", lasting: true },
    ],
    recommended: "1",
    text: true,
    who: ["here", "there"],
    mayAnswer: true,
    done: "closed",
  };
  /** Asks the test keeps itself: `data.q` is one, closed by `over`. */
  const port = () => {
    const over = new Set<number>();
    const asks: NonNullable<ServeBridgeOptions["asks"]> = {
      of: (e, peer) =>
        e.body.data?.q ? { ...ASK, mayAnswer: peer.id === "here" } : undefined,
      reply: (_e, id) => ASK.options.find((o) => o.id === id)?.label,
      open: async (e) => !over.has(e.seq),
    };
    return { asks, over };
  };

  test("it comes with the message, is kept beside it, and is answered by option, once", async () => {
    const { asks, over } = port();
    const { inbox, served, ask, write } = await serving({ asks });
    const c = await connected(served);
    expect(
      ((await (await ask("/bridge")).json()) as { can: object }).can,
    ).toMatchObject({ asks: true });
    const stop = c.connect();
    await inbox.append(
      "s",
      { author: "there", body: { text: "Which? Red, Always", data: { q: 1 } } },
      { basis: null },
    );
    await until(async () => (await c.inbox.stream("h"))?.seq === 1, "the ask");
    const [got] = await c.inbox.history("h", { limit: 1 });
    // Its text reads without it; ids of theirs are under theirs.
    expect(got?.text).toBe("Which? Red, Always");
    expect(got && peerAskOf(got)).toEqual({
      ...ASK,
      who: ["there/here", "there"],
    });
    const id = (await c.inbox.refs("h", 1))[0]?.externalId as string;
    const answer = c.bridge.answer as NonNullable<ProtocolBridge["answer"]>;
    const to = { chat: "c1" };
    for (let i = 0; i < 2; i++) {
      expect(await answer(to, id, "1", { key: "k" })).toEqual({
        externalId: "out:k",
      });
      over.add(1);
    }
    const said = await inbox.history("s", { limit: 9 });
    expect(said.slice(1).map((e) => [e.author.id, e.text, e.replyTo])).toEqual([
      ["here", "Red", 1],
    ]);
    // Another answer comes late.
    await expect(answer(to, id, "1", { key: "k2" })).rejects.toMatchObject({
      retryable: false,
    });
    await write("plain");
    // It says what the option does, but answers nothing.
    await ask("/messages", { chat: "c1", key: "red", text: "Red" });
    const path = `/messages/${encodeURIComponent(id)}/answer`;
    const post = async (body: object, at = path, token = "here") =>
      (await ask(at, { chat: "c1", key: "n", option: "1", ...body }, token))
        .status;
    over.clear();
    expect([
      await post({ option: "9" }),
      await post({ option: undefined }),
      await post({ key: undefined }),
      await post({ key: "plain" }),
      await post({ key: "red" }),
      await post({ key: "out:k", option: "2" }),
      await post({}, "/messages/plain/answer"),
      await post({}, "/messages/none/answer"),
      await post({ chat: "c2" }, path, "other"),
    ]).toEqual([400, 400, 400, 409, 409, 409, 404, 404, 404]);
    expect((await inbox.stream("s"))?.seq).toBe(4);
    await stop();
  });

  test("who may not answer is refused; without asks none is taken", async () => {
    const { asks } = port();
    const { inbox, served, ask } = await serving({ asks });
    await inbox.append(
      "s2",
      { author: "there", body: { text: "?", data: { q: 1 } } },
      { basis: null },
    );
    await inbox.sync([served.bridge(OTHER)]);
    const id = (await inbox.refs("s2", 1))[0]?.externalId ?? "";
    const path = `/messages/${encodeURIComponent(id)}/answer`;
    const body = { chat: "c2", key: "k", option: "1" };
    expect((await ask(path, body, "other")).status).toBe(403);
    const plain = await serving({ inbox });
    expect((await plain.ask(path, body, "other")).status).toBe(404);
    expect((await connected(plain.served)).bridge.answer).toBeUndefined();
    expect((await inbox.stream("s2"))?.seq).toBe(1);
  });

  test("an ask that recommends what grants lastingly is read without that", () => {
    const at = { type: "message", chat: "c1", id: "1", at: AT, text: "?" };
    const read = (ask: object) =>
      (
        readEvent({ ...at, author: SELF, ask: { ...ASK, ...ask } }) as {
          ask?: WireAsk;
        }
      ).ask;
    expect(read({})?.recommended).toBe("1");
    expect(read({ recommended: "2" })?.recommended).toBeUndefined();
    expect(read({ recommended: "3" })?.recommended).toBeUndefined();
  });

  test("a message is kept when its ask cannot be read, and an edit does not leave the old one", async () => {
    let ask: unknown = ASK;
    const { inbox, served } = await serving({
      asks: {
        of: () => ask as WireAsk,
        reply: () => undefined,
        open: async () => true,
      },
    });
    const errors: unknown[] = [];
    const c = await connected(served, "here", (e) => errors.push(e));
    const stop = c.connect();
    const say = (text: string) =>
      inbox.append("s", { author: "there", body: { text } }, { basis: null });
    const bad: unknown[] = [
      { ...ASK, done: "expired" },
      { ...ASK, options: [{ id: "1" }] },
      { ...ASK, who: "here" },
      "what",
    ];
    for (const [i, x] of bad.entries()) {
      ask = x;
      await say(`bad ${i}`);
      await until(
        async () => (await c.inbox.stream("h"))?.seq === i + 1,
        `message ${i}`,
      );
    }
    const all = await c.inbox.history("h", { limit: 9 });
    expect(all.map((e) => [e.text, peerAskOf(e)])).toEqual(
      bad.map((_, i) => [`bad ${i}`, undefined]),
    );
    expect(errors).toHaveLength(bad.length);
    // One that was open is not shown open when what became of it is not known.
    ask = ASK;
    await say("good");
    const last = async () => (await c.inbox.history("h", { limit: 9 })).at(-1);
    await until(async () => (await last())?.text === "good", "the good one");
    const good = await last();
    expect(good && peerAskOf(good)).toBeDefined();
    ask = { ...ASK, done: "expired" };
    await inbox.append(
      "s",
      { author: "there", kind: "edit", target: 5, body: { text: "over" } },
      { basis: null },
    );
    await until(async () => (await last())?.text === "over", "the edit");
    const over = await last();
    expect(over).toMatchObject({ seq: 5, edited: true });
    expect(over && peerAskOf(over)).toBeUndefined();
    await stop();
  });
});
