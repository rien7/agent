import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import {
  createInbox,
  createMemoryStore,
  createSqliteStore,
  type Deliver,
  type Stream,
} from "@rien7/agent-inbox";
import { createSqliteIndex } from "@rien7/agent-index";
import { createSqliteStore as createSqliteMemory } from "@rien7/agent-memory";
import { ok, s } from "@rien7/agent-tools";
import {
  type AgentPlugin,
  asksIn,
  asyncTool,
  createAgent,
  inboxApprove,
  type KeyValue,
  keySegment,
  memoryKv,
  moveKeys,
  pgKv,
  prefixKv,
  segmentName,
  sqliteKv,
} from "../src/index.ts";
import { reminders } from "../src/plugins/reminders.ts";
import { scriptedAdapter } from "../src/testing.ts";
import { kvContract } from "../src/testkit.ts";

// Awaited before any test: starting one takes seconds, which would count
// against the first test's timeout.
const pglite = await PGlite.create();
let pgN = 0;

const tmp = () => join(mkdtempSync(join(tmpdir(), "kit-")), "kv.db");
/** Another connection to a store's file, or another client's store on its table. */
const others = new WeakMap<KeyValue, () => KeyValue | Promise<KeyValue>>();

describe.each([
  ["memory", async () => memoryKv(), undefined],
  [
    "sqlite",
    async () => {
      const file = tmp();
      const open = () => sqliteKv({ db: new Database(file) });
      const kv = open();
      others.set(kv, open);
      return kv;
    },
    true,
  ],
  [
    "pg",
    async () => {
      const prefix = `k${pgN++}_`;
      const open = () => pgKv({ client: pglite, prefix });
      const kv = await open();
      others.set(kv, open);
      return kv;
    },
    true,
  ],
] as const)("kv contract: %s", (_name, make, several) => {
  kvContract((name, fn) => test(name, fn), make, {
    ...(several
      ? {
          again: (kv) => {
            const open = others.get(kv);
            if (!open) throw new Error("not one of these");
            return open();
          },
        }
      : {}),
  });
});

describe("kv: several writers, whole ports, names in keys", () => {
  test("processes that update one key of a SQLite file at once lose nothing", async () => {
    const file = tmp();
    const kv = sqliteKv({ db: new Database(file) });
    const script = join(import.meta.dir, "fixtures", "kv-writer.ts");
    const children = ["p", "q", "r"].map((name) =>
      Bun.spawn([process.execPath, script, file, name, "40"], {
        stderr: "pipe",
      }),
    );
    for (const c of children) {
      expect(await new Response(c.stderr).text()).toBe("");
      expect(await c.exited).toBe(0);
    }
    const all = (await kv.get("all")) as string[];
    expect(all).toHaveLength(120);
    expect(new Set(all).size).toBe(120);
  }, 20_000);

  test("Postgres: a put between an update's read and its write is not lost", async () => {
    const prefix = `k${pgN++}_`;
    const kv = await pgKv({ client: pglite, prefix });
    for (const [was, put] of [
      [undefined, "put"],
      ["old", "put"],
      ["old", undefined],
    ]) {
      await kv.put("k", was);
      let between = true;
      // A client whose first write waits until another's went in.
      const slow = await pgKv({
        prefix,
        client: {
          transaction: (f) => pglite.transaction((tx) => f(tx as never)),
          query: async (text, params) => {
            if (between && /^(INSERT|UPDATE|DELETE)/.test(text)) {
              between = false;
              await kv.put("k", put);
            }
            return pglite.query(text, params);
          },
        },
      });
      expect(await slow.update("k", (v) => `${v}+`)).toBe(`${put}+`);
      expect(await kv.get("k")).toBe(`${put}+`);
    }
  });

  test("an update waits for the inbox's transaction, and a store made meanwhile is fine", async () => {
    const db = new Database(":memory:");
    const kv = sqliteKv({ db });
    const updates = Array.from({ length: 5 }, (_, i) =>
      kv.update("k", (v) => [...((v as number[]) ?? []), i]),
    );
    for (let i = 0; i < 20; i++) {
      await Promise.resolve();
      sqliteKv({ db, prefix: `t${i}_` });
    }
    await Promise.all(updates);
    expect(await kv.get("k")).toEqual([0, 1, 2, 3, 4]);
  });

  test("a store without the whole port is refused where it is given", async () => {
    const { get, put } = memoryKv();
    const half = { get, put } as unknown as KeyValue;
    const says = /no `update`, `list`/;
    expect(() => prefixKv(half, "x/")).toThrow(says);
    const inbox = createInbox({ store: createMemoryStore() });
    const made = (o: object) =>
      createAgent({ id: "a", inbox, runtime: scriptedAdapter(), ...o }).then(
        () => "made",
        (e: Error) => e.message,
      );
    expect(await made({ store: half })).toMatch(says);
    expect(await made({ kv: () => half })).toMatch(says);
  });

  test("segments: no two lists of names make one key, and a plain name is as it was", () => {
    const names = [
      "a",
      "a/b",
      "a|b",
      "b",
      "",
      "%",
      "%2F",
      "%7C",
      "/",
      "|",
      "中",
    ];
    for (const sep of ["/", "|"]) {
      const keys = new Set<string>();
      for (const x of names)
        for (const y of names) keys.add([x, y].map(keySegment).join(sep));
      expect(keys.size).toBe(names.length ** 2);
    }
    for (const n of names) expect(segmentName(keySegment(n))).toBe(n);
    for (const n of ["a", "agent:a", "task:t-1", "telegram:12", "小明 (work)"])
      expect(keySegment(n)).toBe(n);
  });

  /** A plugin that keeps one value under `name` of its storage. */
  const keeper = (plugin: string, name?: string) => {
    const got: { kv?: KeyValue } = {};
    const p: AgentPlugin = {
      name: plugin,
      setup: (ctx) => {
        got.kv = ctx.kv(name);
        return {};
      },
    };
    return { p, kv: () => got.kv as KeyValue };
  };
  const boot = (store: KeyValue, id: string, plugins: AgentPlugin[]) =>
    createAgent({
      id,
      inbox: createInbox({ store: createMemoryStore() }),
      runtime: scriptedAdapter(),
      store,
      plugins,
    });

  test("agents and plugins whose names have a separator do not reach each other's storage", async () => {
    const store = memoryKv();
    const one = keeper("p", "q");
    const two = keeper("p/q");
    const three = keeper("q");
    await boot(store, "a", [one.p, two.p]);
    await boot(store, "a/p", [three.p]);
    await one.kv().put("k", 1);
    await two.kv().put("k", 2);
    await three.kv().put("k", 3);
    expect([...store.data.keys()].sort()).toEqual([
      "kv/a%2Fp/q/k",
      "kv/a/p%2Fq/k",
      "kv/a/p/q/k",
    ]);
  });

  test("keys of an earlier version: a plain name's are read; another's are not lost unseen, and move once", async () => {
    const store = memoryKv();
    await store.put("kv/a/p/k", "kept");
    const plain = keeper("p");
    await boot(store, "a", [plain.p]);
    expect(await plain.kv().get("k")).toBe("kept");

    await store.put("kv/team/a/p/k", "old");
    const other = keeper("p");
    const start = () => boot(store, "team/a", [other.p]);
    await expect(start()).rejects.toThrow(
      'moveKeys(store, "kv/team/a/", "kv/team%2Fa/")',
    );
    expect(await moveKeys(store, "kv/team/a/", "kv/team%2Fa/")).toBe(1);
    await start();
    expect(await other.kv().get("k")).toBe("old");
    expect(await store.list("kv/team/a/")).toEqual([]);
    expect(await moveKeys(store, "kv/team/a/", "kv/team%2Fa/")).toBe(0);
  });

  test("moveKeys: what is there already stays; prefixes that are none are refused", async () => {
    const kv = memoryKv();
    await kv.put("x/1", "old");
    await kv.put("x/2", "old");
    await kv.put("y/1", "new");
    await moveKeys(kv, "x/", "y/");
    expect(Object.fromEntries(kv.data)).toEqual({
      "y/1": '"new"',
      "y/2": '"old"',
    });
    await expect(moveKeys(kv, "x", "z/")).rejects.toThrow("ends with");
    await expect(moveKeys(kv, "y/", "y/z/")).rejects.toThrow("each other");
  });
});

describe("one SQLite connection, several stores", () => {
  // An inbox transaction that waits between its statements, and fails.
  const failing = (db: Database) => {
    const inbox = createSqliteStore({ db });
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const done = inbox
      .transaction(async (tx) => {
        await tx.saveStream(chat);
        await gate;
        throw new Error("boom");
      })
      .then(
        () => "committed",
        (e: Error) => e.message,
      );
    return { inbox, release, done };
  };
  const tick = () => new Promise((r) => setTimeout(r, 5));

  test("a kv write while the inbox is in a transaction is kept when that rolls back", async () => {
    const db = new Database(":memory:");
    const kv = sqliteKv({ db });
    const { inbox, release, done } = failing(db);
    await tick();
    const put = kv.put("k", { v: 1 });
    await tick();
    release();
    expect(await done).toBe("boom");
    await put;
    expect(await kv.get("k")).toEqual({ v: 1 });
    expect(await inbox.transaction((tx) => tx.stream("chat"))).toBeNull();
  });

  test("another store's transaction waits for the inbox's, and is kept", async () => {
    const db = new Database(":memory:");
    const index = createSqliteIndex({ db });
    const memory = createSqliteMemory({ db, space: "a" });
    const { release, done } = failing(db);
    await tick();
    const at = "2026-12-25T00:00:00.000Z";
    const attribution = { kind: "turn", id: "t", author: "agent", at } as const;
    const wrote = memory.write({
      key: "k.md",
      content: "x",
      base: 0,
      attribution,
    });
    const upserted = index.upsert([
      { source: "s", key: "k", chunks: [{ id: "c", text: "hello world" }] },
    ]);
    await tick();
    release();
    expect(await done).toBe("boom");
    expect(await wrote).toMatchObject({ ok: true });
    await upserted;
    expect((await memory.read("k.md"))?.content).toBe("x");
    expect(
      (await index.search({ text: "hello", limit: 5 })).map((h) => h.key),
    ).toEqual(["k"]);
  });

  // Host code inside an inbox transaction, on the inbox's own connection.
  const nested = { name: "SqlError", code: "nested" };
  // Not `.rejects`: on a promise that never settles it blocks the runner, and no timeout fires.
  const errorOf = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: unknown) => e,
    );
  const hosted = async (deliver: Deliver) => {
    const db = new Database(":memory:");
    const kv = sqliteKv({ db });
    const index = createSqliteIndex({ db });
    const memory = createSqliteMemory({ db, space: "a" });
    const inbox = createInbox({ store: createSqliteStore({ db }), deliver });
    await inbox.saveStream(chat);
    const say = (text: string) =>
      inbox.append("chat", { author: "a", body: { text } });
    return { db, kv, index, memory, inbox, say };
  };

  test("a `deliver` hook that writes the kv: refused, and the entry is not written", async () => {
    let write = async () => {};
    const { kv, inbox, say } = await hosted(async () => {
      await write();
      return [];
    });
    write = () => kv.put("k", 1);
    expect(await errorOf(say("one"))).toMatchObject(nested);
    expect(await inbox.history("chat", { limit: 5 })).toEqual([]);
    expect(await kv.get("k")).toBeUndefined();
    // Nothing is stuck.
    write = async () => {};
    await say("two");
    await kv.put("k", 2);
    expect(await kv.get("k")).toBe(2);
    expect(await inbox.history("chat", { limit: 5 })).toHaveLength(1);
  }, 2000);

  test("`unattached`'s `use`: every store on the connection refuses, a kv of its own does not", async () => {
    const { kv, index, memory, inbox } = await hosted(() => []);
    const elsewhere = sqliteKv({ db: new Database(":memory:") });
    await inbox.unattached(["x"], async (free) => {
      for (const call of [
        () => kv.get("k"),
        () => kv.put("k", 1),
        () => index.versions("s"),
        () => index.remove("s", ["k"]),
        () => memory.list(),
        () => inbox.head(),
      ])
        expect(await errorOf(call())).toMatchObject(nested);
      await elsewhere.put("dropped", free);
    });
    expect(await elsewhere.get("dropped")).toEqual(["x"]);
    expect(await kv.get("k")).toBeUndefined();
  }, 2000);

  test("a kv write from elsewhere while a hook runs waits, and is kept when the hook fails", async () => {
    let begin = () => {};
    const begun = new Promise<void>((r) => {
      begin = r;
    });
    const order: string[] = [];
    const { kv, say } = await hosted(async () => {
      begin();
      await tick();
      order.push("hook");
      throw new Error("boom");
    });
    const said = say("one").catch((e: Error) => e.message);
    await begun;
    const put = kv.put("k", 1).then(() => order.push("put"));
    expect(await said).toBe("boom");
    await put;
    expect(order).toEqual(["hook", "put"]);
    expect(await kv.get("k")).toBe(1);
  }, 2000);
});

const until = async (
  cond: () => boolean | Promise<boolean>,
  what: string,
  ms = 3_000,
) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};
const fast = {
  wake: { quietMs: 5, maxWaitMs: 20 },
  run: { noticeMs: 5, tickMs: 0 },
};
const chat: Stream = {
  id: "chat",
  kind: "chat",
  members: [
    { id: "p", kind: "person" },
    { id: "a", kind: "agent" },
  ],
  bindings: [],
};
const slow: AgentPlugin = {
  name: "work",
  setup: (ctx) => ({
    tools: [
      asyncTool(ctx, {
        name: "slow",
        description: "Slow work.",
        input: s.object({}),
        effect: "read",
        run: () => new Promise(() => undefined).then(() => ok(1)),
      }),
    ],
  }),
};

test("a restart over the same database: the turn is resumed, reminders fire, jobs and runtime asks left behind are settled", async () => {
  // Each boot is a new process: its own connection to the same file.
  const file = join(mkdtempSync(join(tmpdir(), "kit-")), "agent.db");
  const boot = async () => {
    const db = new Database(file);
    const store = sqliteKv({ db });
    const inbox = createInbox({ store: createSqliteStore({ db }) });
    const approvals = inboxApprove({
      inbox,
      store: prefixKv(store, "approvals/"),
    });
    await approvals.ready;
    const runtime = scriptedAdapter();
    const agent = await createAgent({
      id: "a",
      inbox,
      runtime,
      chat: "chat",
      store,
      plugins: [reminders(), slow],
      approve: approvals.approve,
      ...fast,
    });
    return { db, store, inbox, approvals, runtime, agent };
  };

  const first = await boot();
  await first.inbox.saveStream(chat);
  await first.agent.start();
  await first.inbox.append(
    "chat",
    { author: "p", body: { text: "remind me, then think" } },
    { basis: null },
  );
  await until(() => first.agent.run.current()?.state === "active", "turn");
  await first.agent.call("remind", {
    at: new Date(Date.now() + 300).toISOString(),
    text: "time to go",
  });
  // The runtime asks for a permission nobody answers before the crash.
  const c1 = first.runtime.conversations.get("agent:a");
  c1?.requests.set("q1", { kind: "approval", tool: "Bash", text: "run ls" });
  c1?.driver.emit({ kind: "approval", requestId: "q1", type: "permission" });
  await until(
    async () =>
      (await asksIn(first.inbox, "chat")).some(
        (x) => x.decision.state === "open",
      ),
    "asked",
  );
  // A job the crashed process was running.
  await first.store.put("kv/a/work/jobs/slow/running", {
    "job-old": { stream: "chat", at: new Date().toISOString() },
  });
  // The process goes away mid-turn (close leaves the run's record as a crash
  // would; closing the connection stands for the process exiting).
  first.approvals.close();
  await first.agent.close();
  const keys = (
    first.db.query("SELECT key FROM kit_kv ORDER BY key").all() as {
      key: string;
    }[]
  ).map((r) => r.key);
  expect(keys).toContain("run/a");
  expect(keys.some((k) => k.startsWith("ctx/agent:a/"))).toBe(true);
  expect(keys.some((k) => k.startsWith("kv/a/reminders/"))).toBe(true);
  first.db.close(true);

  const second = await boot();
  await second.agent.start();
  const c2 = second.runtime.conversations.get("agent:a");
  // The interrupted turn goes again; the reminder still fires.
  await until(() => (c2?.sent().length ?? 0) >= 1, "resumed");
  c2?.driver.emit({ kind: "turn_ended", outcome: "completed" });
  await until(
    async () =>
      (await second.inbox.history("chat", { limit: 50 })).some(
        (e) => e.text === "time to go",
      ),
    "reminder",
  );
  const texts = (await second.inbox.history("chat", { limit: 50 })).map(
    (e) => e.text,
  );
  expect(texts.some((t) => t.includes("interrupted by a restart"))).toBe(true);
  expect(
    (await asksIn(second.inbox, "chat")).map((x) => x.decision.state),
  ).toEqual(["closed"]);
  expect(await second.store.get("kv/a/work/jobs/slow/running")).toEqual({});
  second.approvals.close();
  await second.agent.close();
});

test("a restart while a failed turn waits to be resent: it is still next, and goes when due", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "kit-")), "agent.db");
  const boot = async (skew = 0) => {
    const db = new Database(file);
    const inbox = createInbox({ store: createSqliteStore({ db }) });
    const runtime = scriptedAdapter();
    const agent = await createAgent({
      id: "a",
      inbox,
      runtime,
      chat: "chat",
      store: sqliteKv({ db }),
      wake: fast.wake,
      run: { ...fast.run, now: () => Date.now() + skew },
    });
    const sent = () => runtime.conversations.get("agent:a")?.sent().length ?? 0;
    const end = async () => {
      await agent.close();
      db.close(true);
    };
    return { inbox, runtime, agent, sent, end };
  };

  const first = await boot();
  await first.inbox.saveStream(chat);
  await first.agent.start();
  await first.inbox.append(
    "chat",
    { author: "p", body: { text: "hello" } },
    { basis: null },
  );
  await until(() => first.agent.run.current()?.state === "active", "turn");
  first.runtime.conversations.get("agent:a")?.driver.emit({
    kind: "turn_ended",
    outcome: "failed",
    failure: "overloaded",
  });
  await until(() => first.agent.activity().turn === null, "failed");
  const next = first.agent.activity().next;
  expect(next).toMatchObject({ reason: "person", attempt: 2 });
  await first.end();

  const second = await boot();
  await second.agent.start();
  expect(second.agent.activity().next).toEqual(next);
  expect(second.sent()).toBe(0);
  await second.end();

  const third = await boot(30_000);
  await third.agent.start();
  await until(() => third.agent.run.current()?.state === "active", "resent");
  expect(third.agent.run.current()).toMatchObject({
    id: next?.id,
    attempt: 2,
  });
  expect(third.sent()).toBe(1);
  await third.end();
});
