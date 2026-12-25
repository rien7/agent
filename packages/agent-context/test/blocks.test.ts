import { describe, expect, test } from "bun:test";
import {
  type Block,
  checkBlocks,
  contentHash,
  delivered,
  onceKey,
  packStable,
  packTurn,
  stableDelta,
  stableSnapshot,
} from "../src/core/index.ts";

const b = (
  id: string,
  delivery: Block["delivery"],
  text: string,
  extra: Partial<Block> = {},
): Block => ({
  id,
  source: "test",
  delivery,
  text,
  ...extra,
});

describe("checkBlocks", () => {
  test("ids are dotted lowercase, unique; key only on once", () => {
    expect(
      checkBlocks([
        b("memory.entry", "stable", "x"),
        b("memory.entry", "turn", "y"),
        b("Memory", "turn", "z"),
        b("a..b", "turn", "z"),
        b("notice", "turn", "z", { key: "k" }),
        b("notice-2", "once", "z", { key: "k" }),
        b("s1", "turn", "z", { summary: "a\nb" }),
        b("s2", "turn", "z", { summary: "长".repeat(81) }),
        b("s3", "turn", "z", { summary: "长".repeat(80) }),
      ]),
    ).toEqual([
      { kind: "duplicate_id", id: "memory.entry" },
      { kind: "invalid_id", id: "Memory" },
      { kind: "invalid_id", id: "a..b" },
      { kind: "key_without_once", id: "notice" },
      { kind: "multiline_summary", id: "s1" },
      { kind: "summary_too_long", id: "s2", tokens: 81 },
    ]);
  });
});

describe("once and delivered", () => {
  test("once key defaults to id plus content hash", () => {
    expect(onceKey(b("n", "once", "hi"))).toBe(`n@${contentHash("hi")}`);
    expect(onceKey(b("n", "once", "hi", { key: "notice:1" }))).toBe("notice:1");
    expect(onceKey(b("n", "once", "hi"))).not.toBe(
      onceKey(b("n", "once", "hi!")),
    );
  });

  test("delivered records level, hash of the full text, key and ref", () => {
    expect(
      delivered(b("t", "turn", "now", { ref: "x:y/1" }), "summary"),
    ).toEqual({
      id: "t",
      source: "test",
      delivery: "turn",
      level: "summary",
      hash: contentHash("now"),
      ref: "x:y/1",
    });
    expect(delivered(b("o", "once", "x", { key: "k" }), "full").key).toBe("k");
    expect(() => delivered(b("s", "stable", "x"), "full")).toThrow();
  });

  test("contentHash is 16 hex and sensitive to every character", () => {
    expect(contentHash("abc")).toMatch(/^[0-9a-f]{16}$/);
    expect(contentHash("abc")).not.toBe(contentHash("abd"));
    expect(contentHash("住在杭州")).not.toBe(contentHash("住在上海"));
  });
});

describe("stableDelta", () => {
  const before = stableSnapshot([
    b("memory.entry", "stable", "# 关于\n- 住在杭州\n- 喜欢绿茶"),
    b("rules", "stable", "- a\n- b"),
    b("gone", "stable", "- old"),
    b("t", "turn", "ignored"),
  ]);

  test("snapshot keeps stable blocks only", () => {
    expect([...before.keys()]).toEqual(["memory.entry", "rules", "gone"]);
  });

  test("no change, moves, blank lines and trailing spaces are not drift", () => {
    expect(stableDelta(before, before)).toEqual({
      changes: [],
      driftTokens: 0,
    });
    const moved = new Map(before);
    moved.set("memory.entry", "- 喜欢绿茶  \n\n# 关于\n- 住在杭州\n");
    expect(stableDelta(before, moved)).toEqual({ changes: [], driftTokens: 0 });
  });

  test("added, removed and changed blocks with line-level detail", () => {
    const after = new Map(before);
    after.set("memory.entry", "# 关于\n- 住在上海\n- 喜欢绿茶\n- 喜欢绿茶");
    after.delete("gone");
    after.set("fresh", "- new");
    const d = stableDelta(before, after);
    expect(d.changes).toEqual([
      {
        id: "memory.entry",
        kind: "changed",
        added: ["- 住在上海", "- 喜欢绿茶"],
        removed: ["- 住在杭州"],
      },
      { id: "gone", kind: "removed", added: [], removed: ["- old"] },
      { id: "fresh", kind: "added", added: ["- new"], removed: [] },
    ]);
    expect(d.driftTokens).toBeGreaterThan(0);
  });

  test("drift is in tokens: CJK costs more than ASCII", () => {
    const base = new Map([["x", ""]]);
    const zh = stableDelta(
      base,
      new Map([["x", "住在杭州西湖区"]]),
    ).driftTokens;
    const en = stableDelta(base, new Map([["x", "lives in town"]])).driftTokens;
    expect(zh).toBeGreaterThan(en);
  });
});

describe("standing and attributes", () => {
  test("attribute names are lowercase words and not the renderer's own", () => {
    const b = (attrs: Record<string, string>) => ({
      id: "a",
      source: "s",
      delivery: "opening" as const,
      text: "t",
      attrs,
    });
    expect(checkBlocks([b({ at: "x", state: "failed" })])).toEqual([]);
    expect(checkBlocks([b({ Bad: "x" })])).toEqual([
      { kind: "invalid_attr", id: "a", attr: "Bad" },
    ]);
    expect(checkBlocks([b({ ref: "x" })])).toEqual([
      { kind: "invalid_attr", id: "a", attr: "ref" },
    ]);
  });

  test("opening blocks are packed into the opening, never into a turn", () => {
    const block = {
      id: "a",
      source: "s",
      delivery: "opening" as const,
      text: "t",
      standing: "own" as const,
      attrs: { at: "1<2" },
    };
    expect(packStable([block], { budget: 100, resolvable: false }).text).toBe(
      '<context id="a" source="s" standing="own" at="1&lt;2">\nt\n</context>',
    );
    expect(packTurn([block], { budget: 100, resolvable: false }).text).toBe("");
    expect(() => delivered(block, "full")).toThrow();
  });
});
