import { describe, expect, test } from "bun:test";
import {
  hash,
  lineId,
  normalize,
  occurrences,
  similarity,
  splitLines,
} from "../src/core/index.ts";

describe("normalize", () => {
  test("drops list markers, headings, emphasis, punctuation and whitespace", () => {
    expect(normalize("- **喜欢** 早上 喝咖啡。")).toBe(
      normalize("喜欢早上喝咖啡"),
    );
    expect(normalize("1. [x] Done item!")).toBe("doneitem");
    expect(normalize("## 进行中")).toBe("进行中");
    expect(normalize("> 引用")).toBe("引用");
  });
  test("lines without content have no identity", () => {
    expect(lineId("")).toBeNull();
    expect(lineId("---")).toBeNull();
    expect(lineId("  -  ")).toBeNull();
  });
});

describe("hash", () => {
  test("is deterministic, 16 hex digits, and distinguishes texts", () => {
    expect(hash("a")).toMatch(/^[0-9a-f]{16}$/);
    expect(hash("a")).toBe(hash("a"));
    expect(hash("a")).not.toBe(hash("b"));
  });
});

describe("splitLines", () => {
  test("kinds and ids", () => {
    const lines = splitLines("# 标题\n\n- 一条事实\r\n---");
    expect(lines.map((l) => l.kind)).toEqual([
      "heading",
      "blank",
      "text",
      "text",
    ]);
    expect(lines[1]?.id).toBeNull();
    expect(lines[3]?.id).toBeNull();
    expect(lines[2]?.id).toBe(lineId("一条事实"));
  });
  test("a rewrite that only reformats keeps every identity", () => {
    const a = splitLines("- 住在杭州\n- 喜欢跑步").map((l) => l.id);
    const b = splitLines("* 住在杭州。\n* **喜欢跑步**").map((l) => l.id);
    expect(b).toEqual(a);
  });
});

describe("occurrences", () => {
  test("groups identical lines across notes", () => {
    const occ = occurrences(
      new Map([
        ["a.md", "- x 事实\n"],
        ["b.md", "x 事实"],
      ]),
    );
    expect(occ.get(lineId("x 事实") as string)?.map((o) => o.path)).toEqual([
      "a.md",
      "b.md",
    ]);
  });
});

describe("similarity", () => {
  test("bigram dice works on CJK", () => {
    expect(
      similarity(normalize("每周三下午开组会"), normalize("每周四下午开组会")),
    ).toBeGreaterThan(0.6);
    expect(
      similarity(normalize("每周三下午开组会"), normalize("喜欢喝咖啡")),
    ).toBe(0);
    expect(similarity("ab", "ab")).toBe(1);
  });
});
