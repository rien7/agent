import { describe, expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore,
  type InboxOptions,
  inboxDefaults,
  type Stream,
} from "@rien7/agent-inbox";
import { type BridgePort, runBridges } from "@rien7/agent-inbox/bridges";
import { BridgeError, scriptedBridge } from "@rien7/agent-inbox/testing";
import { createTelemetry, memorySink } from "@rien7/agent-telemetry";
import { createAgent, kitDefaults } from "../src/index.ts";
import { type Contact, contacts } from "../src/plugins/contacts.ts";
import { scriptedAdapter } from "../src/testing.ts";
import { BOB, OWN, rig, STREAM, sleep, until } from "./bridged.ts";

const { reach: _, ...NOWHERE } = BOB;
const FAR: Contact = { ...NOWHERE, reach: { bridge: "x", peer: "bob@far" } };
const PAT: Contact = {
  name: "pat",
  description: "asks for things",
  kind: "person",
  identities: [
    { bridge: "x", id: "u-7" },
    { bridge: "y", id: "pat.y" },
  ],
};
const hosted = (options: Partial<InboxOptions> = {}) =>
  createInbox({
    store: createMemoryStore(),
    route: (i) => ({
      id: `host-${i.chat}`,
      kind: "chat",
      members: [{ id: "a", kind: "agent" }],
      bindings: [],
    }),
    ...options,
  });

describe("contacts: who someone is", () => {
  test("what a contact says begins a conversation where `starts` says so, named as the chat is there", async () => {
    const inbox = hosted();
    const x = scriptedBridge({ id: "x", connect: true });
    const agent = await createAgent({
      id: "a",
      inbox,
      runtime: scriptedAdapter(),
      bridges: [x],
      plugins: [
        contacts({ contacts: [PAT], starts: (i) => i.chat !== "quiet" }),
      ],
    });
    await agent.start();
    const pat = { id: "u-7", kind: "person" as const };
    await x.say({
      chat: "g1",
      externalId: "1",
      author: pat,
      body: { text: "hi" },
      chatName: "Team",
    });
    await x.say({
      chat: "quiet",
      externalId: "2",
      author: pat,
      body: { text: "shh" },
    });
    expect((await inbox.stream("contact:x:g1"))?.title).toBe("Team");
    expect(await inbox.stream("contact:x:quiet")).toBeNull();
    // Left to the inbox's own.
    expect(await inbox.stream("host-quiet")).not.toBeNull();
    await agent.close();
  });

  test("whom a message names is the member they are; naming the agent's own account there mentions the agent", async () => {
    const r = await rig({ contacts: [BOB, PAT] });
    await r.x.say({
      chat: "c1",
      externalId: "named",
      author: { id: "b-1", kind: "agent" },
      body: { text: "@pat @bot" },
      mentions: ["u-7"],
      mentionsSelf: true,
    });
    const [e] = await r.inbox.history(STREAM, { limit: 1 });
    expect(e?.mentions).toEqual(["pat", "a"]);
    await r.agent.close();
  });

  test("a contact's identities are one member, on every bridge, with the host's word for kind and name", async () => {
    const y = scriptedBridge({ id: "y", connect: true });
    const r = await rig({ contacts: [BOB, PAT] });
    await r.agent.close();
    const agent = await createAgent({
      id: "a",
      inbox: r.inbox,
      runtime: scriptedAdapter(),
      bridges: [y],
      plugins: [contacts({ contacts: [{ ...PAT }] })],
    });
    await agent.start();
    await y.say({
      chat: "9",
      externalId: "1",
      author: { id: "pat.y", kind: "agent", name: "The Owner" },
      body: { text: "me, over here" },
    });
    const again = await rig({
      contacts: [BOB, PAT],
      inbox: r.inbox,
      x: r.x,
      store: r.store,
    });
    await again.say("and here", { id: "u-7", kind: "person", chat: "7" });
    for (const id of ["contact:y:9", "contact:x:7"]) {
      const [e] = await r.inbox.history(id, { limit: 5 });
      expect(e?.author).toEqual({ id: "pat", kind: "person", name: "pat" });
    }
    await agent.close();
    await again.agent.close();
  });

  test("a stranger stays what the platform calls them, and is nobody's namesake", async () => {
    const r = await rig({ inbox: hosted() });
    await r.say("hello", { id: "777", kind: "person", name: "Z", chat: "s" });
    await r.say("I am bob", { id: "bob", kind: "agent", chat: "s" });
    await r.say("I am you", { id: "a", kind: "agent", chat: "s" });
    const said = await r.inbox.history("host-s", { limit: 5 });
    expect(said.map((e) => e.author)).toEqual([
      { id: "777", kind: "person", name: "Z" },
      { id: "x:bob", kind: "agent" },
      { id: "x:a", kind: "agent" },
    ]);
    await r.agent.close();
  });

  test("nobody a contact that is an agent brings along is a person, in a chat it began too; the owner is", async () => {
    const owner = { ...OWN, identities: [{ bridge: "x", id: "o-1" }] };
    const first = await rig({ contacts: [BOB, owner] });
    await first.say("hi", { chat: "new" });
    await first.agent.close();
    // Also after a restart: whose chat it is is read off the record.
    const r = await rig({
      contacts: [BOB, owner],
      inbox: first.inbox,
      store: first.store,
      x: first.x,
    });
    for (const chat of ["c1", "new"]) {
      await r.say("a person, really", { id: "eve", kind: "person", chat });
      await r.say("the owner", { id: "o-1", kind: "person", chat });
      const said = await r.inbox.history(`contact:x:${chat}`, { limit: 9 });
      expect(said.slice(-2).map((e) => [e.author.id, e.author.kind])).toEqual([
        ["eve", "agent"],
        ["owner", "person"],
      ]);
    }
    await r.agent.close();
  });

  test("a chat a contact starts gets a stream; a stranger's is the host's to route, or passed over", async () => {
    const r = await rig();
    await r.say("a new matter", { chat: "n1" });
    expect(await r.inbox.stream("contact:x:n1")).toMatchObject({
      kind: "chat",
      title: "bob",
      members: [
        { id: "a", kind: "agent" },
        { id: "bob", kind: "agent" },
      ],
      bindings: [{ bridge: "x", chat: "n1" }],
    });
    expect(r.book.of("contact:x:n1")?.name).toBe("bob");
    await r.say("who, me?", { id: "z", chat: "n2" });
    expect(await r.inbox.bound({ bridge: "x", chat: "n2" })).toBeNull();
    await r.agent.close();
    const h = await rig({ inbox: hosted() });
    await h.say("who, me?", { id: "z", chat: "n2" });
    await h.say("mine", { chat: "n1" });
    expect(await h.inbox.bound({ bridge: "x", chat: "n2" })).toBe("host-n2");
    expect(await h.inbox.bound({ bridge: "x", chat: "n1" })).toBe(
      "contact:x:n1",
    );
    await h.agent.close();
  });

  test("a host that runs its bridges itself takes the hooks from the value", async () => {
    const book = contacts({ contacts: [PAT] });
    const inbox = hosted();
    const agent = await createAgent({
      id: "a",
      inbox,
      runtime: scriptedAdapter(),
      plugins: [book],
    });
    await agent.start();
    const y = scriptedBridge({ id: "y", connect: true });
    const place = new Map<string, unknown>();
    const running = runBridges({
      inbox,
      bridges: [y],
      kv: () => ({
        get: async (k) => place.get(k),
        set: async (k, v) => void place.set(k, v),
      }),
      identify: book.identify,
      route: book.route,
    });
    await until(() => y.connected, "connected");
    await y.say({
      chat: "1",
      externalId: "1",
      author: { id: "pat.y", kind: "person" },
      body: { text: "hi" },
    });
    expect(book.of("contact:y:1")?.name).toBe("pat");
    await running.close();
    await agent.close();
  });
});

describe("contacts: by name", () => {
  test("a new conversation is opened by name, then written on", async () => {
    const r = await rig({ contacts: [FAR, OWN], bridge: { open: true } });
    await r.inTurn(async () => {
      const sent = await r.agent.call("contact_send", {
        contact: "bob",
        text: "draft?",
        title: "Draft",
      });
      expect(sent.result).toMatchObject({
        ok: true,
        value: { stream: "inbox:stream/contact:x:open-1", seq: 1 },
      });
      await r.agent.call("contact_send", { contact: "bob", text: "it is v2" });
      await r.agent.call("message_post", {
        target: "inbox:stream/contact:x:open-1",
        text: "and short",
      });
    });
    expect((await r.agent.sync()).sent).toBe(3);
    expect(r.x.opened).toEqual([
      { peer: "bob@far", title: "Draft", target: { chat: "open-1" } },
    ]);
    expect(r.x.sent.map((s) => [s.target.chat, s.part.text])).toEqual([
      ["open-1", `${inboxDefaults.agents.note}\n\ndraft?`],
      ["open-1", "it is v2"],
      ["open-1", "and short"],
    ]);
    expect(await r.inbox.stream("contact:x:open-1")).toMatchObject({
      title: "Draft",
      members: [
        { id: "a", kind: "agent" },
        { id: "bob", kind: "agent" },
      ],
    });
    await r.inTurn(async () => {
      await r.agent.call("contact_send", {
        contact: "bob",
        text: "another matter",
        new: true,
      });
    });
    expect(r.x.opened).toHaveLength(2);
    await r.agent.close();
  });

  test("held when they wrote meanwhile; what cannot be started, or fails to, says so", async () => {
    const r = await rig({
      contacts: [BOB, { ...FAR, name: "far", identities: [] }, PAT],
      bridge: { open: true },
    });
    r.x.open = async () => {
      throw new BridgeError("gone", { retryable: false });
    };
    await r.inTurn(async () => {
      await r.say("wait");
      const send = { contact: "bob", text: "ready" };
      const held = await r.agent.call("contact_send", send);
      expect(held.result).toMatchObject({ error: { code: "held" } });
      expect(held.text).toContain("wait");
      expect((await r.agent.call("contact_send", send)).result.ok).toBe(true);
      const error = async (input: Record<string, unknown>) =>
        (await r.agent.call("contact_send", { text: "x", ...input })).result;
      expect(await error({ contact: "far" })).toMatchObject({
        error: { code: "unavailable", retry: "never" },
      });
      // No way to start one with them: they have to.
      expect(await error({ contact: "pat" })).toMatchObject({
        error: { code: "invalid_input" },
      });
      expect(await error({ contact: "bob", new: true })).toMatchObject({
        error: { code: "invalid_input" },
      });
      expect(await error({ contact: "carol" })).toMatchObject({
        error: {
          code: "not_found",
          details: { contacts: ["bob", "far", "pat"] },
        },
      });
    });
    await r.agent.close();
  });

  test("the list; contacts saved in the kit's store outlive the process", async () => {
    const r = await rig({ contacts: [BOB] });
    const ann: Contact = {
      ...PAT,
      name: "ann",
      reach: { bridge: "x", target: { chat: "c9" } },
    };
    await r.book.save(ann);
    await expect(r.book.save(BOB)).rejects.toThrow("code");
    await expect(r.book.save(PAT)).rejects.toThrow("is ann's already");
    await expect(r.book.save({ ...OWN, name: "a" })).rejects.toThrow("itself");
    await expect(r.book.remove("bob")).rejects.toThrow("code");
    await r.inTurn(async () => {
      const { text } = await r.agent.call("contact_list", {});
      expect(text).toBe(
        [
          `bob [agent]: reviews drafts · inbox:stream/${STREAM}`,
          "ann [person]: asks for things · inbox:stream/contact:x:c9",
        ].join("\n"),
      );
    });
    await r.agent.close();
    const again = await rig({
      contacts: [BOB],
      inbox: r.inbox,
      store: r.store,
      x: r.x,
    });
    expect(again.book.list().map((c) => c.name)).toEqual(["bob", "ann"]);
    await again.book.remove("ann");
    expect(again.book.of("contact:x:c9")).toBeNull();
    await again.agent.close();
  });

  test("contacts that make no sense are refused", async () => {
    const refused = (all: Contact[], why: string) =>
      expect(() => contacts({ contacts: all })).toThrow(why);
    refused([{ ...BOB, name: "a\nb" }], "one line");
    refused([{ ...BOB, reach: { bridge: "x" } }], "a target or a peer");
    refused([BOB, BOB], "two contacts");
    refused([BOB, { ...BOB, name: "bo" }], "x:b-1 is bob's already");
    const withBridge = (c: Contact) => rig({ contacts: [c] });
    await expect(
      withBridge({ ...BOB, reach: { bridge: "y", peer: "p" } }),
    ).rejects.toThrow("no bridge y");
    await expect(withBridge(FAR)).rejects.toThrow("cannot start conversations");
  });
});

describe("the kit's bridges and whom it writes to", () => {
  const bound: Stream = {
    id: "stranger",
    kind: "chat",
    members: [
      { id: "z", kind: "person" },
      { id: "a", kind: "agent" },
    ],
    bindings: [{ bridge: "x", chat: "zz" }],
  };

  test("by default only to contacts, by any tool; a local stream is no concern", async () => {
    const r = await rig();
    await r.inbox.saveStream(bound);
    // Also not when a contact's chat is only one of the places it goes.
    await r.inbox.saveStream({
      ...bound,
      id: "both",
      bindings: [
        { bridge: "x", chat: "zz2" },
        { bridge: "other", chat: "c1" },
      ],
    });
    await r.inTurn(async () => {
      for (const id of ["stranger", "both"]) {
        const out = await r.agent.call("message_post", {
          target: id,
          text: "hi",
        });
        expect(out.result).toMatchObject({
          ok: false,
          error: { code: "denied", message: kitDefaults.agent.refused },
        });
      }
      const local = await r.agent.call("message_post", { text: "hi" });
      expect(local.result.ok).toBe(true);
    });
    expect(await r.inbox.history("stranger", { limit: 5 })).toEqual([]);
    await r.agent.close();
  });

  test("a chat a contact began is written to until a stranger is in it", async () => {
    const r = await rig();
    await r.say("hey", { chat: "new" });
    const post = async (text: string) => {
      let ok = false;
      await r.inTurn(async () => {
        const out = await r.agent.call("message_post", {
          target: "contact:x:new",
          text,
        });
        ok = out.result.ok;
      });
      return ok;
    };
    await r.active();
    await r.end();
    expect(await post("yes?")).toBe(true);
    await r.say("me too", { id: "eve", chat: "new" });
    await sleep(10);
    if (r.agent.run.current()) await r.end();
    expect(await post("and you?")).toBe(false);
    expect(r.book.of("contact:x:new")).toBeNull();
    await r.agent.close();
  });

  test("someone who wrote before they were a contact is known by what they were called", async () => {
    const r = await rig({ inbox: hosted() });
    await r.say("hello", { id: "u-7", kind: "person", chat: "p" });
    expect(r.book.of("host-p")).toBeNull();
    await r.book.save(PAT);
    expect(r.book.of("host-p")?.name).toBe("pat");
    await r.say("still me", { id: "u-7", kind: "person", chat: "p" });
    expect(r.book.of("host-p")?.name).toBe("pat");
    await r.agent.close();
  });

  test("a host relaxes it, for everyone or by its own rule; chats named by `deliver` are looked at too", async () => {
    const tried = async (
      writesTo?: Parameters<typeof createAgent>[0]["writesTo"],
      plugins = [contacts({ contacts: [BOB] })],
    ) => {
      const inbox = hosted();
      const post = async (stream: string, deliver?: Stream["bindings"]) => {
        try {
          await seen?.append(
            stream,
            { author: "a", body: { text: "hi" } },
            { basis: null, ...(deliver ? { deliver } : {}) },
          );
          return true;
        } catch (e) {
          return (e as { code: string }).code;
        }
      };
      let seen: typeof inbox | undefined;
      const agent = await createAgent({
        id: "a",
        inbox,
        runtime: scriptedAdapter(),
        bridges: [scriptedBridge({ id: "x" })],
        ...(writesTo ? { writesTo } : {}),
        plugins: [
          ...plugins,
          {
            name: "probe",
            setup: (ctx) => {
              seen = ctx.inbox;
              return {};
            },
          },
        ],
      });
      await agent.start();
      await inbox.saveStream(bound);
      const out = [await post("stranger")];
      if (plugins.length) {
        out.push(await post(STREAM));
        out.push(await post(STREAM, [{ bridge: "x", chat: "zz" }]));
        out.push(await post("stranger", []));
      }
      await agent.close();
      return out;
    };
    expect(await tried()).toEqual(["denied", true, "denied", true]);
    expect(await tried("anyone")).toEqual([true, true, true, true]);
    expect(
      await tried(({ stream, to, known }) =>
        to.every((b) => known(b) || stream.id === "stranger"),
      ),
    ).toEqual([true, true, "denied", true]);
    // Bridges and nobody known: nobody is written to until the host says whom.
    expect(await tried(undefined, [])).toEqual(["denied"]);
    expect(await tried("anyone", [])).toEqual([true]);
  });

  test("bridges are connected while the agent runs, with their place in the kit's store", async () => {
    const r = await rig();
    await until(() => r.x.connected, "connected");
    await r.round("hi");
    expect(r.store.data.get("kv/a/bridge/x/at")).toBe("1");
    await r.agent.close();
    expect(r.x.connected).toBe(false);
  });

  test("how each stands is known, and each change of it told", async () => {
    let up = false;
    const x = {
      ...scriptedBridge({ id: "x" }),
      connect: async (port: BridgePort, signal: AbortSignal) => {
        if (!up) throw new Error("no route");
        port.link?.("connected");
        await new Promise((r) => signal.addEventListener("abort", r));
      },
    };
    const sink = memorySink();
    const agent = await createAgent({
      id: "a",
      inbox: hosted(),
      runtime: scriptedAdapter(),
      bridges: [x],
      bridging: { reconnectMs: [1] },
      telemetry: createTelemetry({ sinks: [sink] }),
    });
    const heard: string[] = [];
    const found: unknown[] = [];
    const told: unknown[] = [];
    agent.on((e) => {
      if (e.kind !== "bridge") return;
      heard.push(e.link.state);
      told.push([e.link]);
      found.push(agent.links());
    });
    expect(agent.links()).toEqual([]);
    await agent.start();
    expect(agent.links()).toHaveLength(1);
    await until(() => (agent.links()[0]?.failures ?? 0) >= 2, "tried again");
    up = true;
    await until(() => agent.links()[0]?.state === "connected", "connected");
    expect(found).toEqual(told);
    expect(heard.slice(0, 3)).toEqual(["down", "connecting", "down"]);
    expect(heard.at(-1)).toBe("connected");
    expect(agent.retryBridge("x")).toBe(false);
    await agent.close();
    expect(agent.links()).toEqual([]);
    // Telemetry has what became of it, not each try.
    const seen = (await sink.traces()).filter((t) =>
      t.type.startsWith("bridge."),
    );
    expect(seen.map((t) => t.type).sort()).toEqual([
      "bridge.connected",
      "bridge.down",
    ]);
  });

  test("how they are run is the host's; two with one id are refused", async () => {
    const x = scriptedBridge({ id: "x" });
    let calls = 0;
    const flaky = {
      ...x,
      connect: async () => {
        throw new Error(`down ${++calls}`);
      },
    };
    const errors: string[] = [];
    const make = (bridges: (typeof flaky)[]) =>
      createAgent({
        id: "a",
        inbox: hosted(),
        runtime: scriptedAdapter(),
        bridges,
        bridging: {
          reconnectMs: [1],
          onError: (id, e) => errors.push(`${id}: ${(e as Error).message}`),
        },
      });
    const agent = await make([flaky]);
    await agent.start();
    await until(() => errors.length >= 2, "tried again");
    expect(errors.slice(0, 2)).toEqual(["x: down 1", "x: down 2"]);
    await agent.close();
    await expect(make([flaky, flaky])).rejects.toThrow("one id");
  });
});
