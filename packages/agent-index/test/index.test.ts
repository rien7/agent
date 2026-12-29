import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  type Corpus,
  createMemoryIndex,
  createSqliteIndex,
  type IndexDoc,
  type SqlDatabase,
  sqlQueue,
  sqlSetup,
  sqlTransaction,
  syncIndex,
  terms,
} from "../src/index.ts";
import { indexContract } from "../src/testkit.ts";

describe("memory index", () => indexContract(test, () => createMemoryIndex()));
describe("sqlite index", () =>
  indexContract(test, () =>
    createSqliteIndex({ db: new Database(":memory:") }),
  ));

test("terms", () => {
  expect(terms("  Tea  TEA ｔｅａ 绿茶 ")).toEqual(["tea", "绿茶"]);
});

test("sqlite index persists across connections", async () => {
  const db = new Database(":memory:");
  await createSqliteIndex({ db }).upsert([
    { source: "s", key: "k", version: 3, chunks: [{ id: "1", text: "hello" }] },
  ]);
  const again = createSqliteIndex({ db });
  expect(
    (await again.search({ text: "hello", limit: 5 })).map((h) => h.chunkId),
  ).toEqual(["1"]);
  expect([...(await again.versions("s"))]).toEqual([["k", 3]]);
});

test("sqlite ranks denser matches first", async () => {
  const index = createSqliteIndex({ db: new Database(":memory:") });
  await index.upsert([
    {
      source: "s",
      key: "k",
      chunks: [
        { id: "long", text: `tea ${"filler words here ".repeat(20)}` },
        { id: "short", text: "tea tea tea" },
      ],
    },
  ]);
  expect(
    (await index.search({ text: "tea", limit: 5 })).map((h) => h.chunkId),
  ).toEqual(["short", "long"]);
});

describe("one queue per connection", () => {
  const setup = () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE t (x TEXT)");
    const rows = () =>
      (db.prepare("SELECT x FROM t ORDER BY x").all() as { x: string }[]).map(
        (r) => r.x,
      );
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const failing = sqlTransaction(db, async () => {
      db.prepare("INSERT INTO t VALUES ('rolled back')").run();
      await gate;
      throw new Error("boom");
    }).catch((e: Error) => e.message);
    return { db, rows, release, failing };
  };

  test("work queued while a transaction waits runs after it, outside it", async () => {
    const { db, rows, release, failing } = setup();
    const order: string[] = [];
    const write = sqlQueue(db, () => {
      order.push("write");
      db.prepare("INSERT INTO t VALUES ('kept')").run();
    });
    const other = sqlTransaction(db, () => {
      order.push("transaction");
      db.prepare("INSERT INTO t VALUES ('also kept')").run();
      return 7;
    });
    await Promise.resolve();
    expect(order).toEqual([]);
    release();
    expect(await failing).toBe("boom");
    await write;
    expect(await other).toBe(7);
    expect(order).toEqual(["write", "transaction"]);
    expect(rows()).toEqual(["also kept", "kept"]);
  });

  test("connections do not wait for each other; a failure does not stop the queue", async () => {
    const { db, release, failing } = setup();
    const elsewhere = new Database(":memory:");
    expect(await sqlQueue(elsewhere, () => 1)).toBe(1);
    const thrown = sqlQueue(db, () => {
      throw new Error("bad");
    });
    release();
    await failing;
    await expect(thrown).rejects.toThrow("bad");
    expect(await sqlQueue(db, () => 2)).toBe(2);
  });

  test("setup refuses while a transaction is open", async () => {
    const { db, release, failing } = setup();
    await Promise.resolve();
    expect(() => sqlSetup(db, () => 1)).toThrow("transaction is open");
    release();
    await failing;
    expect(sqlSetup(db, () => 1)).toBe(1);
  });

  test("setup's refusal says what to do, and that works", async () => {
    const { db, release, failing } = setup();
    await Promise.resolve();
    let refused: unknown;
    try {
      createSqliteIndex({ db });
    } catch (e) {
      refused = e;
    }
    expect(refused).toMatchObject({
      name: "SqlError",
      code: "transaction_open",
      message: expect.stringContaining("await sqlQueue(db, () => create"),
    });
    const created = sqlQueue(db, () => createSqliteIndex({ db }));
    release();
    expect(await failing).toBe("boom");
    const index = await created;
    await index.upsert([
      { source: "s", key: "k", chunks: [{ id: "c", text: "hello" }] },
    ]);
    expect(await index.search({ text: "hello", limit: 1 })).toHaveLength(1);
  });

  const nested = { name: "SqlError", code: "nested" };
  // Not `.rejects`: on a promise that never settles it blocks the runner, and no timeout fires.
  const errorOf = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: unknown) => e,
    );
  const memoryDb = () => new Database(":memory:");
  const sleep = (ms = 5) => new Promise((r) => setTimeout(r, ms));

  for (const [name, outer] of [
    ["a queued call", sqlQueue],
    ["a transaction", sqlTransaction],
  ] as const)
    test(`queued from inside ${name}: refused, nothing run, the queue goes on`, async () => {
      const db = memoryDb();
      let ran = 0;
      const inside = async (d: SqlDatabase) => {
        await sleep(); // still inside after a wait
        expect(await errorOf(sqlQueue(d, () => ran++))).toMatchObject(nested);
        expect(await errorOf(sqlTransaction(d, () => ran++))).toMatchObject(
          nested,
        );
        return "done";
      };
      expect(await outer(db, () => inside(db))).toBe("done");
      // Not caught, it is what the outer call rejects with.
      expect(
        await errorOf(outer(db, () => sqlQueue(db, () => ran++))),
      ).toMatchObject(nested);
      expect(ran).toBe(0);
      expect(await sqlQueue(db, () => 1)).toBe(1);
    }, 2000);

  test("another connection may be used inside; back to the first through it is refused", async () => {
    const [a, b] = [memoryDb(), memoryDb()];
    expect(await sqlTransaction(a, () => sqlQueue(b, () => 1))).toBe(1);
    expect(
      await errorOf(
        sqlTransaction(a, () => sqlTransaction(b, () => sqlQueue(a, () => 1))),
      ),
    ).toMatchObject(nested);
  }, 2000);

  test("an unrelated caller waits while a nested one is refused", async () => {
    const db = memoryDb();
    const order: string[] = [];
    let begin = () => {};
    const begun = new Promise<void>((r) => {
      begin = r;
    });
    const outer = sqlTransaction(db, async () => {
      begin();
      await sleep(20);
      expect(await errorOf(sqlQueue(db, () => 1))).toMatchObject(nested);
      order.push("outer");
    });
    await begun;
    const other = sqlQueue(db, () => order.push("other"));
    await Promise.all([outer, other]);
    expect(order).toEqual(["outer", "other"]);
  }, 2000);

  test("work left behind may queue once the call it began in is over", async () => {
    const db = memoryDb();
    let later: Promise<number> | undefined;
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    await sqlTransaction(db, () => {
      later = gate.then(() => sqlQueue(db, () => 3));
    });
    // Also while another transaction is open: it waits for that one.
    const next = sqlTransaction(db, async () => {
      release();
      await sleep();
      return 2;
    });
    expect(await Promise.all([next, later])).toEqual([2, 3]);
  }, 2000);
});

describe("syncIndex", () => {
  const corpus = (
    docs: Map<string, { version: number; text: string }>,
  ): Corpus & { loads: string[][] } => {
    const loads: string[][] = [];
    return {
      source: "notes",
      loads,
      versions: async () => new Map([...docs].map(([k, d]) => [k, d.version])),
      load: async (keys) => {
        loads.push([...keys]);
        return keys.map(
          (k): IndexDoc => ({
            source: "ignored",
            key: k,
            version: docs.get(k)?.version as number,
            chunks: [{ id: "0", text: docs.get(k)?.text as string }],
          }),
        );
      },
    };
  };

  for (const [name, make] of [
    ["memory", () => createMemoryIndex()],
    ["sqlite", () => createSqliteIndex({ db: new Database(":memory:") })],
  ] as const) {
    test(`${name}: upserts only changed documents and removes gone ones`, async () => {
      const index = make();
      const docs = new Map([
        ["a", { version: 1, text: "alpha" }],
        ["b", { version: 1, text: "beta" }],
      ]);
      const c = corpus(docs);
      expect(await syncIndex(index, c)).toEqual({
        upserted: ["a", "b"],
        removed: [],
      });
      expect(await syncIndex(index, c)).toEqual({ upserted: [], removed: [] });
      docs.set("a", { version: 2, text: "alpha two" });
      docs.delete("b");
      expect(await syncIndex(index, c)).toEqual({
        upserted: ["a"],
        removed: ["b"],
      });
      expect(c.loads).toEqual([["a", "b"], ["a"]]);
      expect(
        (await index.search({ text: "two", sources: ["notes"], limit: 5 })).map(
          (h) => h.key,
        ),
      ).toEqual(["a"]);
      expect(await index.search({ text: "beta", limit: 5 })).toEqual([]);
    });
  }

  test("loads in batches", async () => {
    const docs = new Map(
      Array.from({ length: 5 }, (_, i) => [
        `k${i}`,
        { version: 1, text: `doc ${i}` },
      ]),
    );
    const c = corpus(docs);
    await syncIndex(createMemoryIndex(), c, { batch: 2 });
    expect(c.loads.map((l) => l.length)).toEqual([2, 2, 1]);
  });
});
