import { describe, expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore,
  inboxDefaults,
  type Stream,
} from "@rien7/agent-inbox";
import { scriptedBridge } from "@rien7/agent-inbox/testing";
import { createAgent, kitDefaults } from "../src/index.ts";
import {
  type AgentPeersOptions,
  agentPeers,
  defaultAgentPeersText,
} from "../src/plugins/agent-peers.ts";
import type { Contact } from "../src/plugins/contacts.ts";
import { scriptedAdapter } from "../src/testing.ts";
import { BOB, OWN, OWNER, rig, STREAM, sleep, until } from "./bridged.ts";

const people = [OWNER];

describe("agentPeers: waking", () => {
  test("a peer's message wakes as an agent's, is marked with what is expected, and gets no reminder", async () => {
    const r = await rig();
    await r.say("any news?");
    await r.active();
    expect(r.agent.run.current()?.reason).toBe("agent");
    const sent = r.c.sent()[0];
    expect(sent).toContain("bob (agent)");
    expect(sent).toContain("Replying to them is optional");
    await r.end();
    await sleep(20);
    expect(r.agent.run.current()).toBeNull();
    expect(r.c.sent()).toHaveLength(1);
    await r.agent.close();
  });

  test("with a person looking on, its messages still wake the agent, and so do the person's", async () => {
    const r = await rig({ people });
    expect(await r.round()).toBe("agent");
    await r.owner(STREAM, "wrap it up");
    await r.active();
    expect(r.agent.run.current()?.reason).toBe("person");
    await r.agent.close();
  });

  test("in a group people write in from outside, who is meant is the inbox's to say", async () => {
    const ann: Contact = {
      ...OWN,
      name: "ann",
      identities: [{ bridge: "x", id: "u-1" }],
    };
    // The group is the host's, so nobody bob brings is taken for an agent.
    const { reach: _, ...bob } = BOB;
    const r = await rig({ contacts: [bob, ann] });
    await r.inbox.saveStream({
      id: "group",
      kind: "chat",
      members: [
        { id: "a", kind: "agent" },
        { id: "bob", kind: "agent" },
      ],
      bindings: [{ bridge: "x", chat: "g" }],
    });
    await r.say("morning all", { id: "u-1", kind: "person", chat: "g" });
    await r.say("morning", { chat: "g" });
    await sleep(20);
    expect(r.agent.run.current()).toBeNull();
    await r.agent.close();
  });

  test("the rate: the plugin's ceiling, unless the host set its own", async () => {
    const ceiling = async (own?: number) => {
      const r = await rig({
        peers: { agentPerMinute: 1 },
        agent: {
          wake: {
            quietMs: 1,
            maxWaitMs: 5,
            ...(own === undefined ? {} : { agentPerMinute: own }),
          },
        },
      });
      await r.round("1");
      await r.say("2");
      await sleep(30);
      const woken = r.agent.run.current() !== null;
      await r.agent.close();
      return woken;
    };
    expect(await ceiling()).toBe(false);
    expect(await ceiling(5)).toBe(true);
    expect(kitDefaults.agentPeers.agentPerMinute).toBe(30);
  });
});

describe("agentPeers: read and not answered", () => {
  test("it still waits, waking nobody; with `readIsEnough` it is done, unless a person waits there", async () => {
    const after = async (readIsEnough?: boolean, asked = false) => {
      const r = await rig({
        people,
        peers: readIsEnough === undefined ? {} : { readIsEnough },
        // Everyone's message waits, so that a person's does here too.
        inbox: createInbox({
          store: createMemoryStore(),
          awaits: (e, _st, reader) =>
            e.kind === "message" && e.author.id !== reader,
        }),
      });
      if (asked) await r.owner(STREAM, "tell me when it is done");
      await r.round("done");
      if (asked) {
        // The person's is reminded of, as anywhere.
        await r.active("the reminder");
        expect(r.agent.run.current()?.reason).toBe("follow_up");
        await r.end();
      }
      await sleep(20);
      expect(r.agent.run.current()).toBeNull();
      const item = (await r.inbox.list("a")).find((i) => i.stream === STREAM);
      const { doneReason } = await r.inbox.cursor("a", STREAM);
      await r.agent.close();
      return [item?.waiting ?? 0, doneReason];
    };
    expect(await after()).toEqual([1, undefined]);
    expect(await after(true)).toEqual([0, "no_reply"]);
    expect(await after(true, true)).toEqual([2, undefined]);
  });
});

describe("agentPeers: the note", () => {
  test("the first message in a chat that exists starts with it, whatever tool writes it, and once per post", async () => {
    const r = await rig({ peers: { note: "N" } });
    await r.inTurn(async () => {
      const post = { target: `inbox:stream/${STREAM}`, text: "hello" };
      await r.agent.call("message_post", post);
      // The same post again (a resumed turn) is the same entry.
      const again = await r.agent.call("message_post", post);
      expect(again.result).toMatchObject({ value: { duplicate: true } });
    });
    const said = await r.inbox.history(STREAM, { limit: 5 });
    expect(said.map((e) => e.text)).toEqual(["N\n\nhello"]);
    await r.agent.close();
  });

  test("by default the inbox's; none with null, to a person, or once they have written", async () => {
    const PAT: Contact = {
      ...BOB,
      name: "pat",
      kind: "person",
      identities: [],
      reach: { bridge: "x", target: { chat: "c2" } },
    };
    const first = async (peers: AgentPeersOptions, contact: string) => {
      const r = await rig({ contacts: [BOB, PAT], peers });
      if (contact === "answered") await r.round("hi");
      await r.inTurn(async () => {
        await r.agent.call("contact_send", {
          contact: contact === "pat" ? "pat" : "bob",
          text: "hello",
        });
      });
      const id = contact === "pat" ? "contact:x:c2" : STREAM;
      const all = await r.inbox.history(id, { limit: 5 });
      await r.agent.close();
      return all.at(-1)?.text;
    };
    expect(await first({}, "bob")).toBe(
      `${inboxDefaults.agents.note}\n\nhello`,
    );
    expect(await first({ note: null }, "bob")).toBe("hello");
    expect(await first({}, "pat")).toBe("hello");
    expect(await first({}, "answered")).toBe("hello");
  });
});

describe("agentPeers: the budget", () => {
  const small = { notice: 2, limit: 3 };

  test("defaults; what is no budget is refused", () => {
    expect(kitDefaults.agentPeers).toMatchObject({ notice: 30, limit: 60 });
    expect(() => agentPeers({ limit: 0 })).toThrow("at least 1");
    expect(() => agentPeers({ levels: { bob: { notice: 0 } } })).toThrow(
      "at least 1",
    );
  });

  test("a notice, then parked with a word on it; a person reading starts it again", async () => {
    const r = await rig({ peers: small, people });
    await r.round("1");
    expect(await r.events()).toEqual([]);
    await r.round("2");
    await until(async () => (await r.events()).length === 1, "the notice");
    await r.round("3");
    await until(async () => (await r.events()).length === 2, "parked");
    expect(await r.events()).toEqual([
      ["agent-peers", "notice"],
      ["agent-peers", "parked"],
    ]);
    // The agent reads the notice with the stream.
    expect(r.c.sent()[2]).toContain(
      defaultAgentPeersText.notice(
        { id: "bob", kind: "agent" },
        { turns: 2, ...small, parked: false },
      ),
    );
    expect(r.peers.usage("bob")).toEqual({ turns: 3, ...small, parked: true });
    await r.say("4");
    await sleep(30);
    expect(r.agent.run.current()).toBeNull();
    expect((await r.inbox.list("a"))[0]).toMatchObject({ stream: STREAM });

    const upTo = (await r.inbox.stream(STREAM))?.seq ?? 0;
    await r.inbox.seen("owner", STREAM, upTo);
    await r.active("woken");
    expect(r.c.sent().at(-1)).toContain(": 4");
    expect(r.peers.usage("bob")).toMatchObject({ turns: 1, parked: false });
    await r.end();
    await r.agent.close();
  });

  test("per member, whichever chat it writes in; a peer may have levels of its own", async () => {
    const eve: Contact = {
      ...BOB,
      name: "eve",
      identities: [{ bridge: "x", id: "e-1" }],
      reach: { bridge: "x", target: { chat: "c3" } },
    };
    const twice: Contact = {
      ...BOB,
      identities: [...BOB.identities, { bridge: "x", id: "b-2" }],
    };
    const r = await rig({
      contacts: [twice, eve],
      peers: { limit: 9, levels: { bob: { limit: 2 } } },
    });
    await r.round("1");
    await r.say("from elsewhere", { id: "b-2", chat: "c9" });
    await r.active();
    await r.end();
    expect(r.peers.usage("bob")).toMatchObject({ turns: 2, parked: true });
    await r.say("still me", { chat: "c9" });
    await sleep(20);
    expect(r.agent.run.current()).toBeNull();
    await r.say("I am another", { id: "e-1", chat: "c3" });
    await r.active();
    expect(r.peers.usage("eve")).toMatchObject({ turns: 1, limit: 9 });
    expect(r.peers.usage("nobody")).toBeNull();
    await r.agent.close();
  });

  test("the agent reading, a system entry or a turn elsewhere is no attention, and costs nothing", async () => {
    const r = await rig({ peers: small, people });
    await r.round("1");
    await r.inTurn(async () => {});
    await r.inbox.done("a", STREAM);
    await r.inbox.seen("bob", STREAM, 1);
    expect(r.peers.usage("bob")?.turns).toBe(1);
    await r.agent.close();
  });

  test("a person's message is attention, wakes at once, and is counted from", async () => {
    const r = await rig({ peers: small, people });
    for (const t of ["1", "2", "3"]) await r.round(t);
    await until(async () => (await r.events()).length === 2, "parked");
    await r.owner(STREAM, "go on");
    await r.active("woken");
    await r.end();
    expect(r.peers.usage("bob")).toMatchObject({ turns: 1, parked: false });
    await r.round("4");
    await r.round("5");
    expect(r.peers.usage("bob")?.parked).toBe(true);
    await until(
      async () =>
        (await r.events()).filter(([, l]) => l === "parked").length === 2,
      "parked again, said again",
    );
    await r.agent.close();
  });

  test("attention the record does not show is the host's to tell", async () => {
    const r = await rig({ peers: small });
    for (const t of ["1", "2", "3"]) await r.round(t);
    await r.say("4");
    await sleep(20);
    expect(r.agent.run.current()).toBeNull();
    await r.peers.attention("bob");
    await r.active("woken");
    await r.agent.close();
  });

  test("a parked conversation is not told during a turn either, in a chat too", async () => {
    for (const chat of [undefined, STREAM]) {
      const r = await rig({
        peers: small,
        people,
        ...(chat ? { agent: { chat } } : {}),
      });
      for (const t of ["1", "2", "3"]) await r.round(t);
      await r.inTurn(async () => {
        await r.say("psst");
        await sleep(20);
        expect(r.c.driver.steered).toEqual([]);
      });
      await r.agent.close();
    }
  });

  test("the count and what was said outlive a restart, and so does attention shown meanwhile", async () => {
    const r = await rig({ peers: small, people });
    for (const t of ["1", "2", "3"]) await r.round(t);
    await until(async () => (await r.events()).length === 2, "parked");
    await r.agent.close();
    const { inbox, store, x } = r;
    const same = { peers: small, people, inbox, store, x };
    const second = await rig(same);
    expect(second.peers.usage("bob")).toMatchObject({ turns: 3, parked: true });
    await second.say("4");
    await sleep(20);
    expect(second.agent.run.current()).toBeNull();
    expect(await second.events()).toHaveLength(2);
    await second.agent.close();
    await r.inbox.seen("owner", STREAM, 3);
    const third = await rig(same);
    await third.active("woken");
    await third.agent.close();
  });

  test("attention from another process is noticed while parked", async () => {
    const store = createMemoryStore();
    const r = await rig({
      peers: { ...small, checkMs: 5 },
      people,
      inbox: createInbox({ store }),
    });
    for (const t of ["1", "2", "3"]) await r.round(t);
    await r.say("4");
    await createInbox({ store }).seen("owner", STREAM, 2);
    await r.active("woken");
    await r.agent.close();
  });

  test("without contacts it goes by the members alone, and leaves streams bound to nothing be", async () => {
    const inbox = createInbox({
      store: createMemoryStore(),
      route: (i) => ({
        id: `r-${i.chat}`,
        kind: "chat",
        members: [{ id: "a", kind: "agent" }],
        bindings: [],
      }),
    });
    await inbox.saveStream({
      id: "local",
      kind: "task",
      members: [
        { id: "a", kind: "agent" },
        { id: "worker", kind: "agent" },
      ],
      bindings: [],
    });
    const x = scriptedBridge({ id: "x", connect: true });
    const peers = agentPeers({ limit: 1 });
    const runtime = scriptedAdapter();
    const agent = await createAgent({
      id: "a",
      inbox,
      runtime,
      bridges: [x],
      writesTo: "anyone",
      plugins: [peers],
      wake: { quietMs: 1, maxWaitMs: 5 },
      run: { tickMs: 0 },
    });
    await agent.start();
    const turn = async () => {
      await until(() => agent.run.current()?.state === "active", "a turn");
      runtime.conversations
        .get("agent:a")
        ?.driver.emit({ kind: "turn_ended", outcome: "completed" });
      await until(() => agent.run.current() === null, "idle");
    };
    await x.say({
      chat: "1",
      externalId: "1",
      author: { id: "b-1", kind: "agent" },
      body: { text: "hi" },
    });
    await turn();
    expect(peers.usage("b-1")).toMatchObject({ turns: 1, parked: true });
    for (const text of ["one", "two"]) {
      await inbox.append(
        "local",
        { author: "worker", body: { text } },
        { basis: null },
      );
      await turn();
    }
    expect(peers.usage("worker")).toBeNull();
    await agent.close();
  });
});

describe("agentPeers: parked, until the host's person says go on", () => {
  /** Bob, parked at its limit with a message waiting; the member the host was told of. */
  const parked = async () => {
    const asked: { stream: string; peer: string }[] = [];
    const inbox = createInbox({ store: createMemoryStore() });
    inbox.on((e) => {
      if (e.kind !== "appended" || e.entry.kind !== "event") return;
      const data = e.entry.body.data as { budget?: string; peer: string };
      if (data?.budget === "parked")
        asked.push({ stream: e.stream.id, peer: data.peer });
    });
    const r = await rig({ inbox, peers: { notice: 1, limit: 2 } });
    for (const t of ["1", "2"]) await r.round(t);
    await until(() => asked.length === 1, "the host is told");
    await r.say("3");
    await sleep(20);
    expect(r.agent.run.current()).toBeNull();
    expect(asked).toEqual([{ stream: STREAM, peer: "bob" }]);
    // The event is for the host and the record: the other side is not sent it.
    await r.agent.sync();
    expect(r.x.sent).toEqual([]);
    return { r, peer: asked[0]?.peer ?? "" };
  };

  test("it hears the event, asks, and calls `attention`: what waited wakes the agent, and the count starts again", async () => {
    const { r, peer } = await parked();
    await r.agent.peers?.attention(peer);
    await r.active("woken");
    expect(r.c.sent().at(-1)).toContain(": 3");
    expect(r.peers.usage("bob")).toMatchObject({ turns: 1, parked: false });
    await r.end();
    await r.agent.close();
  });

  test("or it lets the person into the stream, and they read or write there", async () => {
    for (const how of ["read", "write"]) {
      const { r } = await parked();
      const st = (await r.inbox.stream(STREAM)) as Stream;
      await r.inbox.saveStream({ ...st, members: [...st.members, OWNER] });
      // Being let in is no attention yet.
      await sleep(10);
      expect(r.agent.run.current()).toBeNull();
      if (how === "write") await r.owner(STREAM, "go on");
      else await r.inbox.seen("owner", STREAM, 3);
      await r.active(`woken by a ${how}`);
      expect(r.peers.usage("bob")).toMatchObject({ turns: 1, parked: false });
      await r.end();
      await r.agent.close();
    }
  });
});

describe("agentPeers: installed with bridges", () => {
  const make = async (o: Partial<Parameters<typeof createAgent>[0]>) => {
    const x = scriptedBridge({ id: "x", connect: true });
    const runtime = scriptedAdapter();
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream({
      id: "s",
      kind: "chat",
      members: [
        { id: "a", kind: "agent" },
        { id: "b-1", kind: "agent" },
      ],
      bindings: [{ bridge: "x", chat: "1" }],
    });
    const agent = await createAgent({
      id: "a",
      inbox,
      runtime,
      bridges: [x],
      writesTo: "anyone",
      wake: { quietMs: 1, maxWaitMs: 5 },
      run: { tickMs: 0 },
      ...o,
    });
    await agent.start();
    /** A turn for the other agent's message, with `f` in it. */
    const turn = async <T>(f: () => Promise<T>) => {
      await until(() => x.connected, "connected");
      await x.say({
        chat: "1",
        externalId: "1",
        author: { id: "b-1", kind: "agent" },
        body: { text: "hello" },
      });
      await until(() => agent.run.current()?.state === "active", "a turn");
      const out = await f();
      runtime.conversations
        .get("agent:a")
        ?.driver.emit({ kind: "turn_ended", outcome: "completed" });
      await until(() => agent.run.current() === null, "idle");
      return out;
    };
    return { agent, turn };
  };

  test("by itself, with the defaults", async () => {
    const { agent, turn } = await make({});
    await turn(async () => {});
    expect(agent.peers?.usage("b-1")).toEqual({
      turns: 1,
      notice: 30,
      limit: 60,
      parked: false,
    });
    await agent.close();
  });

  test("not with `false`, nor for an agent without bridges", async () => {
    const off = await make({ agentPeers: false });
    expect(off.agent.peers).toBeNull();
    await off.turn(async () => {});
    await off.agent.close();
    const alone = await createAgent({
      id: "a",
      inbox: createInbox({ store: createMemoryStore() }),
      runtime: scriptedAdapter(),
    });
    expect(alone.peers).toBeNull();
    await alone.close();
  });

  test("one of the host's own takes its place: one instance, counting once", async () => {
    const own = agentPeers({ levels: { "b-1": { limit: 9 } } });
    const { agent, turn } = await make({ plugins: [own] });
    expect(agent.peers).toBe(own);
    await turn(async () => {});
    expect(own.usage("b-1")).toMatchObject({ turns: 1, limit: 9 });
    await agent.close();
    await expect(
      make({ plugins: [agentPeers()], agentPeers: false }),
    ).rejects.toThrow("agentPeers: false");
  });
});

describe("agentPeers: status", () => {
  test("in the context only where the host switched it on, for one peer", async () => {
    const shown = async (status?: boolean, third = false) => {
      const r = await rig({
        people,
        peers: status === undefined ? {} : { status },
      });
      if (third) {
        const st = (await r.inbox.stream(STREAM)) as Stream;
        await r.inbox.saveStream({
          ...st,
          members: [...st.members, { id: "eve", kind: "agent" }],
        });
      }
      await r.round("one");
      r.x.status({ chat: "c1" }, "working");
      await sleep(5);
      await r.round("two");
      r.x.status({ chat: "c1" }, "idle");
      await sleep(5);
      await r.round("three");
      await r.agent.close();
      return r.c
        .sent()
        .map((t) => t.includes(`bob (inbox:stream/${STREAM}) is working`));
    };
    expect(await shown(true)).toEqual([false, true, false]);
    expect(await shown()).toEqual([false, false, false]);
    expect(await shown(true, true)).toEqual([false, false, false]);
  });
});
