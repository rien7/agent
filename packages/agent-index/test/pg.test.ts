import { afterAll, describe, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { createMemoryIndex } from "../src/index.ts";
import { createPgIndex } from "../src/pg.ts";
import { indexContract } from "../src/testkit.ts";

// One PGlite per file: each case gets fresh tables through a unique prefix.
// Awaited before any test: starting one takes seconds, which would count
// against the first test's timeout.
const db = await PGlite.create({ extensions: { pg_trgm } });
afterAll(() => db.close());
let n = 0;
const fresh = (trigram = false) =>
  createPgIndex({ client: db, prefix: `t${n++}_`, trigram });

describe("pg index", () => indexContract(test, () => fresh()));
describe("pg index with pg_trgm", () => indexContract(test, () => fresh(true)));

test("ranks the same as the in-memory index", async () => {
  const docs = [
    {
      source: "s",
      key: "k",
      chunks: [
        { id: "a", text: `tea ${"filler words here ".repeat(5)}` },
        { id: "b", text: "tea tea tea" },
        { id: "c", text: "Tea and more tea, 绿茶" },
      ],
    },
  ];
  const pg = await fresh();
  const mem = createMemoryIndex();
  await pg.upsert(docs);
  await mem.upsert(docs);
  const q = { text: "tea", limit: 10 };
  const [a, b] = [await pg.search(q), await mem.search(q)];
  expect(a.map((h) => h.chunkId)).toEqual(b.map((h) => h.chunkId));
  a.forEach((h, i) => {
    expect(h.score).toBeCloseTo(b[i]?.score as number, 9);
  });
});

test("LIKE wildcards in terms are literal", async () => {
  const index = await fresh(true);
  await index.upsert([
    {
      source: "s",
      key: "k",
      chunks: [
        { id: "1", text: "100% sure" },
        { id: "2", text: "1000 sure" },
        { id: "3", text: "a_b c\\d" },
      ],
    },
  ]);
  expect(
    (await index.search({ text: "100%", limit: 5 })).map((h) => h.chunkId),
  ).toEqual(["1"]);
  expect(
    (await index.search({ text: "a_b", limit: 5 })).map((h) => h.chunkId),
  ).toEqual(["3"]);
  expect(
    (await index.search({ text: "c\\d", limit: 5 })).map((h) => h.chunkId),
  ).toEqual(["3"]);
  expect(
    (await index.search({ text: "_", limit: 5 })).map((h) => h.chunkId),
  ).toEqual(["3"]);
});

test("rejects unsafe prefixes", async () => {
  expect(createPgIndex({ client: db, prefix: "x; drop" })).rejects.toThrow(
    "invalid prefix",
  );
});
