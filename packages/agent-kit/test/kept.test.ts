/**
 * What the kit and its plugins keep, written by several at once: two stores
 * on one table stand for two processes. And what an earlier version left.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInbox, createMemoryStore } from "@rien7/agent-inbox";
import { p, scriptedJudge } from "@rien7/agent-judge/testing";
import { defineTool, ok, s } from "@rien7/agent-tools";
import {
  createReceipts,
  type KeyValue,
  kitDefaults,
  kvSkills,
  memoryKv,
  prefixKv,
  SkillConflict,
  sqliteKv,
} from "../src/index.ts";
import type { AgentPeers } from "../src/plugins/agent-peers.ts";
import type { Contact } from "../src/plugins/contacts.ts";
import { kvReminderStore, type Reminder } from "../src/plugins/reminders.ts";
import { judgeScreen } from "../src/plugins/screen.ts";
import { dictOf, isCount } from "../src/shape.ts";
import { BOB, OWNER, rig, STREAM, until } from "./bridged.ts";

/** Two connections to one file. */
const pair = (): [KeyValue, KeyValue] => {
  const file = join(mkdtempSync(join(tmpdir(), "kit-")), "kv.db");
  const open = () => sqliteKv({ db: new Database(file) });
  return [open(), open()];
};
const range = (n: number) => Array.from({ length: n }, (_, i) => i);
const keys = async (kv: KeyValue, prefix = "") =>
  (await kv.list(prefix)).map((x) => x.key).sort();

describe("reminders", () => {
  const r = (id: string): Reminder => ({
    id,
    stream: "chat",
    at: "2030-01-01T00:00:00.000Z",
    text: `t ${id}`,
  });
  const ids = async (store: { all(): Promise<Reminder[]> }) =>
    (await store.all()).map((x) => x.id).sort();

  test("set at once, by two processes, they are all there; and so for removing", async () => {
    const stores = pair().map((kv) => kvReminderStore(kv, "reminders"));
    const [a, b] = stores as [(typeof stores)[0], (typeof stores)[0]];
    await Promise.all(
      range(20).map((i) => (i % 2 ? a : b).put(r(`${10 + i}`))),
    );
    expect(await ids(a)).toEqual(range(20).map((i) => `${10 + i}`));
    await Promise.all([
      ...range(10).map((i) => (i % 2 ? a : b).remove(`${10 + i}`)),
      a.put(r("new")),
    ]);
    expect(await ids(b)).toEqual([...range(10).map((i) => `${20 + i}`), "new"]);
  });

  test("the array of an earlier version is read, and goes with its reminders", async () => {
    const kv = memoryKv();
    await kv.put("reminders", [r("1"), r("2"), { id: 3 }, null]);
    const store = kvReminderStore(kv, "reminders");
    await store.put(r("4"));
    expect(await ids(store)).toEqual(["1", "2", "4"]);
    await store.put({ ...r("1"), text: "changed" });
    expect((await store.all()).find((x) => x.id === "1")?.text).toBe("changed");
    await store.remove("1");
    expect(await ids(store)).toEqual(["2", "4"]);
    await store.remove("2");
    expect(await keys(kv)).toEqual(["reminders/4"]);
    // One that another process still has the array of.
    expect(await ids(kvReminderStore(kv, "reminders"))).toEqual(["4"]);
  });
});

describe("contacts", () => {
  const person = (name: string, id = name): Contact => ({
    name,
    description: "someone",
    kind: "person",
    identities: [{ bridge: "x", id }],
  });

  test("saved at once, by two processes, they are all there after a restart", async () => {
    const [one, two] = pair();
    const a = await rig({ store: one as never });
    const b = await rig({ store: two as never });
    await Promise.all(
      range(12).map((i) => (i % 2 ? a : b).book.save(person(`c${10 + i}`))),
    );
    await a.agent.close();
    await b.agent.close();
    const again = await rig({ store: one as never });
    expect(
      again.book
        .list()
        .map((c) => c.name)
        .filter((n) => n.startsWith("c")),
    ).toEqual(range(12).map((i) => `c${10 + i}`));
    await again.agent.close();
  });

  test("chats opened at once are all kept, the newest up to a limit; removed with the contact", async () => {
    const store = memoryKv();
    const ann: Contact = {
      ...person("ann/work", "u-1"),
      reach: { bridge: "x", peer: "u-1" },
    };
    const limit = kitDefaults.contacts.opened;
    // As an earlier version kept them, one short of the limit.
    await store.put(
      "kv/a/contacts/opened/ann/work",
      range(limit - 1).map((i) => ({ bridge: "x", chat: `old${i}` })),
    );
    await store.put("kv/a/contacts/book", [ann]);
    const r = await rig({ store, bridge: { open: true } });
    await r.inTurn(async () => {
      await Promise.all(
        range(5).map((i) =>
          r.agent.call("contact_send", {
            contact: "ann/work",
            text: `hi ${i}`,
            new: true,
          }),
        ),
      );
    });
    const kept = (await store.get("kv/a/contacts/opened/ann%2Fwork")) as {
      chat: string;
    }[];
    expect(kept).toHaveLength(limit);
    expect(
      kept
        .slice(-5)
        .map((b) => b.chat)
        .sort(),
    ).toEqual(["open-1", "open-2", "open-3", "open-4", "open-5"]);
    expect(kept[0]?.chat).toBe("old4");
    expect(await store.get("kv/a/contacts/opened/ann/work")).toBeUndefined();
    await r.book.remove("ann/work");
    expect(await keys(store, "kv/a/contacts/")).toEqual([]);
    await r.agent.close();
  });
});

describe("skills", () => {
  const skill = (name: string, body = "Do it.") => ({
    name,
    description: `When ${name} is asked for.`,
    body,
  });

  test("two processes: all that are put are listed, and of two edits of one version one is refused", async () => {
    const [one, two] = pair();
    const stores = [kvSkills(one), kvSkills(two)] as const;
    await Promise.all(
      range(12).map((i) => stores[(i % 2) as 0 | 1].put(skill(`s${10 + i}`))),
    );
    expect((await stores[0].list()).map((m) => m.name)).toEqual(
      range(12).map((i) => `s${10 + i}`),
    );
    const base = (await stores[0].read("s10"))?.hash as string;
    const edits = await Promise.allSettled(
      range(6).map((i) =>
        stores[(i % 2) as 0 | 1].put(skill("s10", `v${i}`), { base }),
      ),
    );
    const won = edits.filter((e) => e.status === "fulfilled");
    expect(won).toHaveLength(1);
    for (const e of edits)
      if (e.status === "rejected")
        expect(e.reason).toBeInstanceOf(SkillConflict);
    expect((await stores[1].read("s10"))?.hash).toBe(
      (won[0] as PromiseFulfilledResult<{ hash: string }>).value.hash,
    );
  });

  test("skills of an earlier version are listed without its index, which goes with the next change", async () => {
    const kv = memoryKv();
    await kvSkills(kv).put(skill("old"));
    await kv.put("index", [{ name: "gone", description: "x", hash: "y" }]);
    const store = kvSkills(kv);
    expect((await store.list()).map((m) => m.name)).toEqual(["old"]);
    await store.put(skill("new"));
    expect(await keys(kv)).toEqual(["skill/new", "skill/old"]);
  });
});

test("screen: two processes on one budget make no more calls than it allows", async () => {
  let asked = 0;
  const [one, two] = pair();
  const screens = [one, two].map((store) =>
    judgeScreen({
      judge: scriptedJudge(() => {
        asked++;
        return { wake: p(0.9) };
      }),
      instructions: "",
      perHour: 7,
      store,
    }),
  );
  const item = { item: { stream: "g" }, entries: [] } as never;
  const signal = new AbortController().signal;
  const verdicts = await Promise.all(
    range(20).map((i) => screens[i % 2]?.([item], signal)),
  );
  expect(asked).toBe(7);
  expect(verdicts.flat().filter((v) => v === "wake")).toHaveLength(7);
  // A store that fails does not lift the limit: what is known here counts.
  const broken = judgeScreen({
    judge: scriptedJudge(() => ({ wake: p(0.9) })),
    instructions: "",
    perHour: 2,
    store: {
      ...memoryKv(),
      update: () => Promise.reject(new Error("disk full")),
    },
  });
  const out = [];
  for (let i = 0; i < 4; i++) out.push(...(await broken([item], signal)));
  expect(out).toEqual(["wake", "wake", "skip", "skip"]);
});

describe("receipts", () => {
  const scope = { agent: "a", conversation: "c", turn: "t" };
  const ctx = {
    scope,
    signal: new AbortController().signal,
    call: { id: "1" },
  } as never;
  const counted = (callKey?: () => string) => {
    let ran = 0;
    const tool = defineTool({
      name: "w",
      description: "Writes.",
      input: s.object({ n: s.number() }),
      effect: "write",
      ...(callKey ? { callKey } : {}),
      run: async () => {
        ran++;
        return ok(ran);
      },
    });
    return { tool: tool as never, ran: () => ran };
  };

  test("two processes with one call: it runs in one of them", async () => {
    const m = counted();
    await Promise.all(
      pair().map((kv, i) =>
        createReceipts(kv, { agent: "a", once: true, instance: `p${i}` }).run(
          m.tool,
          { n: 1 },
          ctx,
          scope,
        ),
      ),
    );
    expect(m.ran()).toBe(1);
  });

  test("different calls at once each keep theirs; a stored one that is none is left out", async () => {
    const [one, two] = pair();
    await one.put("turn", {
      turn: "t",
      calls: { "w|x": 7, "w|y": { state: "done" } },
    });
    const m = counted();
    const by = [one, two].map((kv, i) =>
      createReceipts(kv, { agent: "a", instance: `p${i}` }),
    );
    await Promise.all(
      range(12).map((n) => by[n % 2]?.run(m.tool, { n }, ctx, scope)),
    );
    const kept = await by[0]?.read();
    expect(Object.values(kept?.calls ?? {}).map((c) => c.state)).toEqual(
      range(12).map(() => "done"),
    );
  });
});

describe("agentPeers: two processes with one peer", () => {
  const state = (kv: KeyValue) =>
    kv.get("kv/a/agent-peers/state/bob") as Promise<{
      turns: number;
      round: number;
      marks: Record<string, unknown>;
    }>;

  test("the turns of both are counted, and each hears of the other's", async () => {
    const [one, two] = pair();
    const inbox = createMemoryStore();
    const a = await rig({ store: one as never });
    const b = await rig({
      store: two as never,
      inbox: createInbox({ store: inbox }),
    });
    await Promise.all([a.round("1"), b.round("1")]);
    await a.round("2");
    await until(async () => (await state(one)).turns === 3, "three turns");
    await a.round("3");
    await until(() => a.peers.usage("bob")?.turns === 4, "known in a");
    // A person's attention in one is the other's too.
    await b.peers.attention("bob");
    expect((await state(one)).turns).toBe(0);
    await a.round("4");
    await until(() => a.peers.usage("bob")?.turns === 1, "started again");
    await a.agent.close();
    await b.agent.close();
  });

  test("streams that are gone are forgotten, and what is stored is looked at before it is used", async () => {
    const store = memoryKv();
    const marks = JSON.parse(
      `{"__proto__":{"seq":3,"seen":{}},"gone":{"seq":1,"seen":{"owner":1}},"bad":7,"${STREAM}":{"seq":0,"seen":{"owner":"x"}}}`,
    );
    await store.put("kv/a/agent-peers/state/bob", {
      turns: 2,
      round: "x",
      said: "?",
      marks,
    });
    const r = await rig({ store, people: [OWNER], contacts: [BOB] });
    await r.round("1");
    await until(async () => (await state(store)).turns === 3, "counted");
    await until(
      async () => Object.keys((await state(store)).marks).join() === STREAM,
      "only the stream there is",
    );
    expect(await state(store)).toMatchObject({ round: 0 });
    expect((r.peers as AgentPeers).usage("bob")?.turns).toBe(3);
    await r.agent.close();
  });

  test("a peer whose name has a separator goes on from where an earlier version kept it", async () => {
    const store = memoryKv();
    const name = "bob/x";
    await store.put(`kv/a/agent-peers/state/${name}`, {
      turns: 5,
      round: 1,
      marks: {},
    });
    const r = await rig({ store, contacts: [{ ...BOB, name }] });
    await r.round("1");
    await until(() => r.peers.usage(name)?.turns === 6, "six");
    await r.agent.close();
    expect(await keys(store, "kv/a/agent-peers/")).toEqual([
      "kv/a/agent-peers/state/bob%2Fx",
    ]);
  });
});

test("a dictionary read back takes any key for a key, and leaves out what is not one of its values", () => {
  const d = dictOf(
    JSON.parse('{"__proto__":1,"constructor":2,"x":"no","y":3}'),
    isCount,
  );
  expect(Object.keys(d).sort()).toEqual(["__proto__", "constructor", "y"]);
  expect(d.toString).toBeUndefined();
  d.__proto__ = 5;
  expect(JSON.parse(JSON.stringify(d)).y).toBe(3);
  expect(Object.keys(d)).toContain("__proto__");
  for (const none of [null, undefined, 7, "x", [1, 2]])
    expect(Object.keys(dictOf(none, isCount))).toEqual([]);
});

test("prefixes of a prefix: what a plugin keeps is what it lists", async () => {
  const kv = memoryKv();
  const mine = prefixKv(prefixKv(kv, "a/"), "b/");
  await mine.put("x", 1);
  await kv.put("a/bx", 2);
  expect(await mine.list("")).toEqual([{ key: "x", value: 1 }]);
});
