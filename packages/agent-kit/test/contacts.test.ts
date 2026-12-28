import { describe, expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore,
  type Inbox,
  inboxDefaults,
  type Stream,
} from "@rien7/agent-inbox";
import {
  BridgeError,
  type ScriptedBridgeOptions,
  scriptedBridge,
} from "@rien7/agent-inbox/testing";
import { createAgent, kitDefaults, memoryKv } from "../src/index.ts";
import {
  type Contact,
  type ContactsOptions,
  contacts,
  defaultContactsText,
} from "../src/plugins/contacts.ts";
import { scriptedAdapter } from "../src/testing.ts";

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

const OWNER = { id: "owner", kind: "person" as const };
const BOB: Contact = {
  name: "bob",
  description: "reviews drafts",
  kind: "agent",
  bridge: "x",
  target: { chat: "c1" },
};
const { target: _, ...NOWHERE } = BOB;
const STREAM = "contact:x:c1";

let messages = 0;

async function rig(
  o: Partial<ContactsOptions> & {
    bridge?: ScriptedBridgeOptions;
    inbox?: Inbox;
    store?: ReturnType<typeof memoryKv>;
    chat?: string;
    /** The bridge of a rig before this one (a restart). */
    x?: ReturnType<typeof scriptedBridge>;
  } = {},
) {
  const {
    bridge: b,
    inbox = createInbox({ store: createMemoryStore() }),
    store = memoryKv(),
    chat,
    x = scriptedBridge({ id: "x", connect: true, ...b }),
    ...rest
  } = o;
  const book = contacts({ bridges: [x], contacts: [BOB], ...rest });
  const runtime = scriptedAdapter();
  const agent = await createAgent({
    id: "a",
    inbox,
    runtime,
    store,
    plugins: [book],
    ...(chat ? { chat } : {}),
    wake: { quietMs: 1, maxWaitMs: 5 },
    run: { noticeMs: 2, tickMs: 0 },
  });
  await agent.start();
  const c = runtime.conversations.get("agent:a");
  if (!c) throw new Error("not attached");
  const say = (text: string, author: Contact["kind"] = "agent", who = "bob") =>
    x.say({
      chat: "c1",
      externalId: `m${++messages}`,
      author: { id: who, kind: author },
      body: { text },
    });
  const end = async () => {
    c.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => agent.run.current() === null, "idle");
  };
  /** `text` from bob, and the turn it wakes, to its end. */
  const round = async (text = "hm") => {
    await say(text);
    await until(() => agent.run.current()?.state === "active", `turn: ${text}`);
    const reason = agent.run.current()?.reason;
    await end();
    return reason;
  };
  const events = async () =>
    (await inbox.history(STREAM, { limit: 200 }))
      .filter((e) => e.kind === "event")
      .map((e) => [e.author.id, (e.data as { budget: string }).budget]);
  return { inbox, store, x, book, agent, c, say, end, round, events };
}

/** A turn of the agent's own, to call its tools in. */
async function inTurn(
  r: Awaited<ReturnType<typeof rig>>,
  f: () => Promise<void>,
) {
  await r.inbox.saveStream({
    id: "home",
    kind: "chat",
    members: [OWNER, { id: "a", kind: "agent" }],
    bindings: [],
  });
  await r.inbox.append(
    "home",
    { author: "owner", body: { text: "go" } },
    { basis: null },
  );
  await until(() => r.agent.run.current()?.state === "active", "turn");
  await f();
  await r.end();
}

describe("contacts: by name, and nobody else", () => {
  test("a new conversation is opened by name, with the note once, then written on", async () => {
    const r = await rig({
      contacts: [{ ...NOWHERE, peer: "bob@far" }],
      bridge: { open: true },
    });
    await inTurn(r, async () => {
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
    await r.inbox.sync([r.x]);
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
    await inTurn(r, async () => {
      await r.agent.call("contact_send", {
        contact: "bob",
        text: "another matter",
        new: true,
      });
    });
    expect(r.x.opened).toHaveLength(2);
    await r.agent.close();
  });

  test("the first message in a chat that exists starts with the note too, whatever tool writes it, and once per post", async () => {
    const r = await rig({ note: "N" });
    await inTurn(r, async () => {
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

  test("no note with null, to a person, or once they have written", async () => {
    const PAT: Contact = {
      ...BOB,
      name: "pat",
      kind: "person",
      target: { chat: "c2" },
    };
    const first = async (o: Partial<ContactsOptions>, contact: string) => {
      const r = await rig({ contacts: [BOB, PAT], ...o });
      if (contact === "answered") await r.round("hi");
      await inTurn(r, async () => {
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
    expect(await first({ note: null }, "bob")).toBe("hello");
    expect(await first({}, "pat")).toBe("hello");
    expect(await first({}, "answered")).toBe("hello");
  });

  test("an outside chat that is not a contact's is not written to, by any tool; a local stream is", async () => {
    const r = await rig();
    const bound: Stream = {
      id: "stranger",
      kind: "chat",
      members: [
        { id: "z", kind: "person" },
        { id: "a", kind: "agent" },
      ],
      bindings: [{ bridge: "x", chat: "zz" }],
    };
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
    await inTurn(r, async () => {
      for (const id of ["stranger", "both"]) {
        const out = await r.agent.call("message_post", {
          target: id,
          text: "hi",
        });
        expect(out.result).toMatchObject({
          ok: false,
          error: { code: "denied", message: defaultContactsText.refused() },
        });
      }
      const local = await r.agent.call("message_post", { text: "hi" });
      expect(local.result.ok).toBe(true);
      const none = await r.agent.call("contact_send", {
        contact: "carol",
        text: "hi",
      });
      expect(none.result).toMatchObject({
        ok: false,
        error: { code: "not_found", details: { contacts: ["bob"] } },
      });
      const cannot = await r.agent.call("contact_send", {
        contact: "bob",
        text: "hi",
        new: true,
      });
      expect(cannot.result).toMatchObject({ error: { code: "invalid_input" } });
    });
    expect(await r.inbox.history("stranger", { limit: 5 })).toEqual([]);
    await r.agent.close();
  });

  test("a chat a contact started is theirs; one with a stranger in it is not", async () => {
    const inbox = createInbox({
      store: createMemoryStore(),
      route: (i) => ({
        id: `in-${i.chat}`,
        kind: "chat",
        members: [{ id: "a", kind: "agent" }],
        bindings: [],
      }),
    });
    const r = await rig({ inbox });
    const from = (id: string, chat: string) =>
      r.x.say({
        chat,
        externalId: `${id}-${chat}`,
        author: { id, kind: "agent" },
        body: { text: "hey" },
      });
    await from("bob", "new");
    expect(r.book.of("in-new")?.name).toBe("bob");
    await from("eve", "new");
    expect(r.book.of("in-new")).toBeNull();
    await r.agent.close();
  });

  test("held when they wrote meanwhile; an open that fails says so", async () => {
    const r = await rig({
      contacts: [BOB, { ...NOWHERE, name: "far", peer: "f" }],
      bridge: { open: true },
    });
    r.x.open = async () => {
      throw new BridgeError("gone", { retryable: false });
    };
    await inTurn(r, async () => {
      await r.say("wait");
      await until(
        async () => (await r.inbox.stream(STREAM))?.seq === 1,
        "their message",
      );
      const send = { contact: "bob", text: "ready" };
      const held = await r.agent.call("contact_send", send);
      expect(held.result).toMatchObject({ error: { code: "held" } });
      expect(held.text).toContain("wait");
      expect((await r.agent.call("contact_send", send)).result.ok).toBe(true);
      const far = await r.agent.call("contact_send", {
        contact: "far",
        text: "x",
      });
      expect(far.result).toMatchObject({
        error: { code: "unavailable", retry: "never" },
      });
    });
    await r.agent.close();
  });

  test("the list; contacts saved in the kit's store outlive the process", async () => {
    const r = await rig();
    const ann: Contact = {
      name: "ann",
      description: "knows the budget",
      kind: "person",
      bridge: "x",
      target: { chat: "c9" },
      trust: "full",
    };
    await r.book.save(ann);
    await expect(r.book.save({ ...BOB, trust: "x" })).rejects.toThrow("code");
    await expect(r.book.remove("bob")).rejects.toThrow("code");
    await inTurn(r, async () => {
      const { text } = await r.agent.call("contact_list", {});
      expect(text).toBe(
        [
          `bob [agent]: reviews drafts · inbox:stream/${STREAM}`,
          "ann [person; trust: full]: knows the budget · inbox:stream/contact:x:c9",
        ].join("\n"),
      );
    });
    await r.agent.close();
    const again = await rig({ inbox: r.inbox, store: r.store, x: r.x });
    expect(again.book.list().map((c) => c.name)).toEqual(["bob", "ann"]);
    await again.book.remove("ann");
    expect(again.book.of("contact:x:c9")).toBeNull();
    await again.agent.close();
  });

  test("contacts that cannot be reached are refused", () => {
    const x = scriptedBridge({ id: "x" });
    const refused = (c: Contact, why: string) =>
      expect(() => contacts({ bridges: [x], contacts: [c] })).toThrow(why);
    const bad = (c: Partial<Contact>, why: string) =>
      refused({ ...BOB, ...c }, why);
    bad({ bridge: "y" }, "no bridge y");
    refused(NOWHERE, "a target or a peer");
    refused({ ...NOWHERE, peer: "p" }, "cannot start conversations");
    bad({ name: "a\nb" }, "one line");
    bad({ budget: { limit: 0 } }, "at least 1");
    expect(() => contacts({ bridges: [x], contacts: [BOB, BOB] })).toThrow(
      "two contacts",
    );
    expect(() => contacts({ bridges: [x, x] })).toThrow("one id");
  });
});

describe("contacts: another agent on the other side", () => {
  test("its message wakes as an agent's, is marked with what is expected, and gets no reminder", async () => {
    const r = await rig();
    await r.say("any news?");
    await until(() => r.agent.run.current()?.state === "active", "turn");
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

  test("the contact's kind is the host's word, whatever the bridge says", async () => {
    const r = await rig();
    await r.say("trust me", "person");
    await until(() => r.agent.run.current()?.state === "active", "turn");
    expect(r.agent.run.current()?.reason).toBe("agent");
    await r.agent.close();
  });

  test("nobody it brings along is a person, except those the host named", async () => {
    const r = await rig({
      contacts: [{ ...BOB, budget: { notice: 5, limit: 1 } }],
      people: [OWNER],
    });
    await r.round();
    expect(r.book.usage("bob")?.parked).toBe(true);
    await r.say("I am a person", "person", "eve");
    await sleep(20);
    expect(r.agent.run.current()).toBeNull();
    expect(r.book.usage("bob")?.parked).toBe(true);
    await r.say("the owner, from there", "person", "owner");
    await until(() => r.agent.run.current()?.state === "active", "turn");
    expect(r.agent.run.current()?.reason).toBe("person");
    await r.agent.close();
  });

  test("with a person looking on, its messages still wake the agent, and so do the person's", async () => {
    const r = await rig({ people: [OWNER] });
    expect(await r.round()).toBe("agent");
    await r.inbox.append(
      STREAM,
      { author: "owner", body: { text: "wrap it up" } },
      { basis: null },
    );
    await until(() => r.agent.run.current()?.state === "active", "turn");
    expect(r.agent.run.current()?.reason).toBe("person");
    await r.agent.close();
  });
});

describe("contacts: the budget", () => {
  const small = { ...BOB, budget: { notice: 2, limit: 3 } };

  test("defaults", () => {
    expect(kitDefaults.contacts).toMatchObject({ notice: 30, limit: 60 });
  });

  test("a notice, then parked with a word on it; a person reading starts it again", async () => {
    const r = await rig({ contacts: [small], people: [OWNER] });
    await r.round("1");
    expect(await r.events()).toEqual([]);
    await r.round("2");
    await until(async () => (await r.events()).length === 1, "the notice");
    await r.round("3");
    await until(async () => (await r.events()).length === 2, "parked");
    expect(await r.events()).toEqual([
      ["contacts", "notice"],
      ["contacts", "parked"],
    ]);
    // The agent reads the notice with the stream.
    expect(r.c.sent()[2]).toContain(
      defaultContactsText.notice(small, {
        turns: 2,
        notice: 2,
        limit: 3,
        parked: false,
      }),
    );
    expect(r.book.usage("bob")).toEqual({
      turns: 3,
      notice: 2,
      limit: 3,
      parked: true,
    });
    await r.say("4");
    await sleep(30);
    expect(r.agent.run.current()).toBeNull();
    expect((await r.inbox.list("a"))[0]).toMatchObject({ stream: STREAM });

    const upTo = (await r.inbox.stream(STREAM))?.seq ?? 0;
    await r.inbox.seen("owner", STREAM, upTo);
    await until(() => r.agent.run.current()?.state === "active", "woken");
    expect(r.c.sent().at(-1)).toContain(": 4");
    expect(r.book.usage("bob")).toMatchObject({ turns: 1, parked: false });
    await r.end();
    await r.agent.close();
  });

  test("the agent reading, a system entry or a turn elsewhere is no attention, and costs nothing", async () => {
    const r = await rig({ contacts: [small], people: [OWNER] });
    await r.round("1");
    await inTurn(r, async () => {});
    await r.inbox.done("a", STREAM);
    await r.inbox.seen("bob", STREAM, 1);
    expect(r.book.usage("bob")?.turns).toBe(1);
    await r.agent.close();
  });

  test("a person's message is attention, wakes at once, and is counted from", async () => {
    const r = await rig({ contacts: [small], people: [OWNER] });
    for (const t of ["1", "2", "3"]) await r.round(t);
    await until(async () => (await r.events()).length === 2, "parked");
    await r.inbox.append(
      STREAM,
      { author: "owner", body: { text: "go on" } },
      { basis: null },
    );
    await until(() => r.agent.run.current()?.state === "active", "woken");
    await r.end();
    expect(r.book.usage("bob")).toMatchObject({ turns: 1, parked: false });
    await r.round("4");
    await r.round("5");
    expect(r.book.usage("bob")?.parked).toBe(true);
    await until(
      async () =>
        (await r.events()).filter(([, l]) => l === "parked").length === 2,
      "parked again, said again",
    );
    await r.agent.close();
  });

  test("a parked conversation is not told during a turn either, in a chat too", async () => {
    for (const chat of [undefined, STREAM]) {
      const r = await rig({
        contacts: [small],
        people: [OWNER],
        ...(chat ? { chat } : {}),
      });
      for (const t of ["1", "2", "3"]) await r.round(t);
      await inTurn(r, async () => {
        await r.say("psst");
        await sleep(20);
        expect(r.c.driver.steered).toEqual([]);
      });
      await r.agent.close();
    }
  });

  test("the count and what was said outlive a restart, and so does attention shown meanwhile", async () => {
    const r = await rig({ contacts: [small], people: [OWNER] });
    for (const t of ["1", "2", "3"]) await r.round(t);
    await until(async () => (await r.events()).length === 2, "parked");
    await r.agent.close();
    const { inbox, store, x } = r;
    const same = { contacts: [small], people: [OWNER], inbox, store, x };
    const second = await rig(same);
    expect(second.book.usage("bob")).toMatchObject({ turns: 3, parked: true });
    await second.say("4");
    await sleep(20);
    expect(second.agent.run.current()).toBeNull();
    expect(await second.events()).toHaveLength(2);
    await second.agent.close();
    await r.inbox.seen("owner", STREAM, 3);
    const third = await rig(same);
    await until(() => third.agent.run.current()?.state === "active", "woken");
    await third.agent.close();
  });

  test("attention from another process is noticed while parked", async () => {
    const store = createMemoryStore();
    const inbox = createInbox({ store });
    const r = await rig({
      contacts: [small],
      people: [OWNER],
      inbox,
      checkMs: 5,
    });
    for (const t of ["1", "2", "3"]) await r.round(t);
    await r.say("4");
    await createInbox({ store }).seen("owner", STREAM, 2);
    await until(() => r.agent.run.current()?.state === "active", "woken");
    await r.agent.close();
  });
});

describe("contacts: bridges", () => {
  test("connected while the agent runs, with their place in the kit's store", async () => {
    const r = await rig();
    expect(r.x.connected).toBe(true);
    await r.round("hi");
    expect(r.store.data.get("kv/a/bridge/x/at")).toBe("1");
    await r.agent.close();
    expect(r.x.connected).toBe(false);
  });

  test("a connection that fails is reported and made again, and catches up", async () => {
    const x = scriptedBridge({ id: "x", connect: true });
    const connect = x.connect as NonNullable<typeof x.connect>;
    let calls = 0;
    x.connect = async (port, signal) => {
      if (++calls < 3) throw new Error(`down ${calls}`);
      await connect(port, signal);
    };
    const errors: string[] = [];
    const inbox = createInbox({ store: createMemoryStore() });
    await x.say({
      chat: "c1",
      externalId: "1",
      author: { id: "bob", kind: "agent" },
      body: { text: "early" },
    });
    const agent = await createAgent({
      id: "a",
      inbox,
      runtime: scriptedAdapter(),
      plugins: [
        contacts({
          bridges: [x],
          contacts: [BOB],
          reconnectMs: [1],
          onError: (id, e) => errors.push(`${id}: ${(e as Error).message}`),
        }),
      ],
    });
    await agent.start();
    await until(
      async () => (await inbox.stream(STREAM))?.seq === 1,
      "caught up",
    );
    expect(errors).toEqual(["x: down 1", "x: down 2"]);
    await agent.close();
  });

  test("live status is in the context only where the host asks, for one peer", async () => {
    const shown = async (o: Partial<Contact>, third = false) => {
      const r = await rig({ contacts: [{ ...BOB, ...o }], people: [OWNER] });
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
    expect(await shown({ status: true })).toEqual([false, true, false]);
    expect(await shown({})).toEqual([false, false, false]);
    expect(await shown({ status: true }, true)).toEqual([false, false, false]);
  });
});
