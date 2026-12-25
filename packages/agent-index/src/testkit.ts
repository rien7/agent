/**
 * Contract suite every SearchIndex backend must pass. Framework-free: pass
 * your runner's `test` and a factory returning a fresh, empty index.
 */

import type { SearchIndex } from "./types.ts";

type Register = (name: string, fn: () => Promise<void>) => void;

/** JSON with object keys sorted: attribute order is not part of the contract. */
const canon = (v: unknown): string =>
  JSON.stringify(v, (_, x) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(
          Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : x,
  );

function eq(actual: unknown, expected: unknown, what: string) {
  const a = canon(actual);
  const e = canon(expected);
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
}

const ids = (hits: { key: string; chunkId: string }[]) =>
  hits.map((h) => `${h.key}#${h.chunkId}`).sort();

export function indexContract(
  register: Register,
  make: () => Promise<SearchIndex> | SearchIndex,
) {
  const seeded = async () => {
    const index = await make();
    await index.upsert([
      {
        source: "notes",
        key: "a.md",
        version: 1,
        chunks: [
          {
            id: "1",
            text: "Prefers green tea in the morning",
            at: "2026-01-01T00:00:00Z",
            attrs: { author: "owner" },
          },
          {
            id: "2",
            text: "早上喝绿茶，不加糖",
            at: "2026-02-01T00:00:00Z",
            attrs: { author: "agent" },
          },
          {
            id: "3",
            text: "Runs on Tuesdays",
            attrs: { pinned: true, author: "agent", n: 2 },
          },
        ],
      },
      {
        source: "chat",
        key: "c1",
        version: "v1",
        chunks: [
          {
            id: "m1",
            text: "Do you want TEA or coffee?",
            at: "2026-03-01T00:00:00Z",
          },
        ],
      },
    ]);
    return index;
  };

  register("matches every term, ignoring case and order", async () => {
    const index = await seeded();
    eq(
      ids(await index.search({ text: "tea", limit: 10 })),
      ["a.md#1", "c1#m1"],
      "tea",
    );
    eq(
      ids(await index.search({ text: "MORNING green", limit: 10 })),
      ["a.md#1"],
      "two terms",
    );
    eq(
      ids(await index.search({ text: "tea tuesday", limit: 10 })),
      [],
      "no chunk has both",
    );
    eq(await index.search({ text: "   ", limit: 10 }), [], "empty query");
  });

  register(
    "substring matching works for CJK, short and long terms",
    async () => {
      const index = await seeded();
      eq(
        ids(await index.search({ text: "绿茶", limit: 10 })),
        ["a.md#2"],
        "two chars",
      );
      eq(
        ids(await index.search({ text: "不加糖", limit: 10 })),
        ["a.md#2"],
        "three chars",
      );
      eq(
        ids(await index.search({ text: "糖", limit: 10 })),
        ["a.md#2"],
        "one char",
      );
      eq(
        ids(await index.search({ text: "ues", limit: 10 })),
        ["a.md#3"],
        "inside a word",
      );
    },
  );

  register("terms with quotes and operators are literal", async () => {
    const index = await make();
    await index.upsert([
      {
        source: "s",
        key: "k",
        chunks: [{ id: "1", text: 'say "AND" or NOT* (x)' }],
      },
    ]);
    eq(
      ids(await index.search({ text: '"and"', limit: 10 })),
      ["k#1"],
      "quoted",
    );
    eq(
      ids(await index.search({ text: "not* (x)", limit: 10 })),
      ["k#1"],
      "operators",
    );
    eq(
      ids(await index.search({ text: "OR", limit: 10 })),
      ["k#1"],
      "bare operator word",
    );
  });

  register("filters by source, key, attrs and time", async () => {
    const index = await seeded();
    eq(
      ids(await index.search({ text: "tea", sources: ["chat"], limit: 10 })),
      ["c1#m1"],
      "source",
    );
    eq(
      ids(await index.search({ text: "tea", keys: ["a.md"], limit: 10 })),
      ["a.md#1"],
      "key",
    );
    eq(
      ids(await index.search({ text: "tea", sources: [], limit: 10 })),
      [],
      "no sources",
    );
    eq(
      ids(
        await index.search({
          text: "s",
          attrs: { author: "agent" },
          limit: 10,
        }),
      ),
      ["a.md#3"],
      "attr",
    );
    eq(
      ids(
        await index.search({ text: "ues", attrs: { pinned: true }, limit: 10 }),
      ),
      ["a.md#3"],
      "bool attr",
    );
    const attr = async (attrs: Record<string, string | number | boolean>) =>
      ids(await index.search({ text: "ues", attrs, limit: 10 }));
    eq(await attr({ n: 2 }), ["a.md#3"], "number attr");
    eq(await attr({ n: "2" }), [], "a string is not a number");
    eq(await attr({ pinned: 1 }), [], "true is not 1");
    eq(await attr({ n: true }), [], "a number is not true");
    eq(
      ids(
        await index.search({ text: "tea", attrs: { author: null }, limit: 10 }),
      ),
      ["c1#m1"],
      "null attr",
    );
    eq(
      ids(
        await index.search({
          text: "tea",
          since: "2026-02-01T00:00:00Z",
          limit: 10,
        }),
      ),
      ["c1#m1"],
      "since",
    );
    eq(
      ids(
        await index.search({
          text: "e",
          until: "2026-01-31T00:00:00Z",
          limit: 10,
        }),
      ),
      ["a.md#1"],
      "until excludes undated",
    );
  });

  register("sorts by time and honours limit", async () => {
    const index = await seeded();
    const hits = await index.search({ text: "e", sort: "time", limit: 10 });
    eq(
      hits.map((h) => h.chunkId),
      ["m1", "1", "3"],
      "newest first, undated last",
    );
    eq((await index.search({ text: "e", limit: 2 })).length, 2, "limit");
    const one = (await index.search({ text: "绿茶", limit: 1 }))[0];
    eq(
      one && {
        source: one.source,
        key: one.key,
        text: one.text,
        at: one.at,
        attrs: one.attrs,
      },
      {
        source: "notes",
        key: "a.md",
        text: "早上喝绿茶，不加糖",
        at: "2026-02-01T00:00:00Z",
        attrs: { author: "agent" },
      },
      "hit fields",
    );
  });

  register(
    "upsert replaces a document's chunks; remove and clear drop them",
    async () => {
      const index = await seeded();
      await index.upsert([
        {
          source: "notes",
          key: "a.md",
          version: 2,
          chunks: [{ id: "9", text: "black tea now" }],
        },
      ]);
      eq(
        ids(await index.search({ text: "tea", sources: ["notes"], limit: 10 })),
        ["a.md#9"],
        "replaced",
      );
      eq(
        ids(await index.search({ text: "绿茶", limit: 10 })),
        [],
        "old chunks gone",
      );
      eq([...(await index.versions("notes"))], [["a.md", 2]], "versions");
      await index.remove("notes", ["a.md", "missing"]);
      eq([...(await index.versions("notes"))], [], "removed");
      eq(
        ids(await index.search({ text: "tea", limit: 10 })),
        ["c1#m1"],
        "other source kept",
      );
      if (index.clear) {
        await index.state.set("chat", { cursor: 3 });
        await index.clear("chat");
        eq(await index.search({ text: "tea", limit: 10 }), [], "cleared");
        eq(await index.state.get("chat"), undefined, "state cleared");
      }
    },
  );

  register("state is per source and round-trips JSON", async () => {
    const index = await make();
    eq(await index.state.get("x"), undefined, "unset");
    await index.state.set("x", { cursor: 7, keys: ["a"] });
    await index.state.set("y", 1);
    eq(await index.state.get("x"), { cursor: 7, keys: ["a"] }, "x");
    eq(
      Object.keys((await index.state.get("x")) as object),
      ["cursor", "keys"],
      "key order kept",
    );
    eq(await index.state.get("y"), 1, "y");
  });
}
