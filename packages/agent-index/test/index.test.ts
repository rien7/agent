import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  type Corpus,
  createMemoryIndex,
  createSqliteIndex,
  type IndexDoc,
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
