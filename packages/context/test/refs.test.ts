import { describe, expect, test } from "bun:test";
import {
  extractRefs,
  matchesShort,
  parseRef,
  SHORT_LENGTH,
  shorten,
  shortSuffix,
} from "../src/core/index.ts";

const aliases = { m: "agent:message", c: "agent:conversation" };
const uuid = "0193f2a4-7b1c-7d3e-9a8b-1c2d3e4f5a6b";

describe("parseRef", () => {
  test("full reference", () => {
    expect(parseRef(`agent:message/${uuid}`, aliases)).toEqual({
      form: "full",
      kind: "agent:message",
      id: uuid,
      text: `agent:message/${uuid}`,
    });
  });
  test("short reference uses the alias table", () => {
    expect(parseRef("m:2d3e4f5a6b", aliases)).toMatchObject({
      form: "short",
      kind: "agent:message",
      suffix: "2d3e4f5a6b",
    });
  });
  test("unknown alias, wrong length, uppercase and plain URLs are not references", () => {
    expect(parseRef("x:2d3e4f5a6b", aliases)).toBeNull();
    expect(parseRef("m:2d3e4f5a6", aliases)).toBeNull();
    expect(parseRef("m:2D3E4F5A6B", aliases)).toBeNull();
    expect(parseRef("https://example.com/a", aliases)).toBeNull();
  });
});

describe("short suffix", () => {
  test("is the last 10 hex digits", () => {
    expect(SHORT_LENGTH).toBe(10);
    expect(shortSuffix(uuid)).toBe("2d3e4f5a6b");
    expect(matchesShort(uuid, "2d3e4f5a6b")).toBe(true);
    expect(matchesShort(uuid, "0000000000")).toBe(false);
  });
  test("non-hex ids have no short form", () => {
    expect(shortSuffix("not-an-id")).toBeNull();
    const ref = parseRef("agent:message/abc_def", aliases);
    expect(ref && shorten(ref, aliases)).toEqual(ref);
  });
  test("shorten uses the alias of the kind", () => {
    const ref = parseRef(`agent:message/${uuid}`, aliases);
    expect(ref && shorten(ref, aliases).text).toBe("m:2d3e4f5a6b");
  });
});

describe("extractRefs", () => {
  test("links and bare full references, in order", () => {
    const text = `见 [那次讨论](m:2d3e4f5a6b)，以及 agent:conversation/${uuid}。[网页](https://x.y/z)`;
    const found = extractRefs(text, aliases);
    expect(found.map((f) => [f.ref.form, f.label])).toEqual([
      ["short", "那次讨论"],
      ["full", null],
    ]);
  });
  test("a full reference inside a link is reported once", () => {
    const found = extractRefs(`[x](agent:message/${uuid})`, aliases);
    expect(found).toHaveLength(1);
    expect(found[0]?.label).toBe("x");
  });
  test("bare short references are ignored", () => {
    expect(extractRefs("时间 m:2d3e4f5a6b 附近", aliases)).toEqual([]);
  });
});
