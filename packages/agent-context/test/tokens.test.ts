import { expect, test } from "bun:test";
import { estimateTokens, fitLines } from "../src/core/index.ts";

test("CJK costs more per character than English", () => {
  expect(estimateTokens("")).toBe(0);
  expect(estimateTokens("住在杭州")).toBe(4);
  expect(estimateTokens("abcd")).toBe(2);
  expect(estimateTokens("住在杭州")).toBeGreaterThan(estimateTokens("live"));
  expect(estimateTokens("a  \n\t b")).toBe(1);
});

test("custom rates", () => {
  expect(estimateTokens("中文", { cjk: 2, other: 0, space: 0 })).toBe(4);
});

test("fitLines cuts at line boundaries and reports what it left out", () => {
  const text = "第一行内容\n第二行内容\n第三行内容";
  expect(fitLines(text, 100)).toEqual({
    text,
    complete: true,
    omittedLines: 0,
  });
  expect(fitLines(text, 11)).toEqual({
    text: "第一行内容\n第二行内容",
    complete: false,
    omittedLines: 1,
  });
  expect(fitLines(text, 1)).toEqual({
    text: "",
    complete: false,
    omittedLines: 3,
  });
});
