import { expect, test } from "bun:test";
import { checkSeq } from "../src/core/index.ts";

test("a seq above the last runs; at or below it is already done", () => {
  expect(checkSeq(undefined, 1)).toBe("run");
  expect(checkSeq(40, 41)).toBe("run");
  expect(checkSeq(40, 45)).toBe("run");
  expect(checkSeq(41, 41)).toBe("already");
  expect(checkSeq(41, 3)).toBe("already");
});

test("a seq must be a positive integer", () => {
  expect(() => checkSeq(undefined, 0)).toThrow(RangeError);
  expect(() => checkSeq(1, 1.5)).toThrow(RangeError);
  expect(() => checkSeq(1, Number.NaN)).toThrow(RangeError);
});
