import { expect, test } from "bun:test";
import { dataDefaults, defaultCoalescePolicy, plan } from "../src/index.ts";

test("defaults: 300 ms quiet, 2 s at most", () => {
  expect(dataDefaults.subscription).toEqual({ quietMs: 300, maxWaitMs: 2_000 });
  expect(defaultCoalescePolicy).toBe(dataDefaults.subscription);
});

test("nothing arrived: idle", () => {
  expect(plan([], 1_000)).toEqual({ idle: true });
});

test("runs once changes are quiet", () => {
  expect(plan([1_000], 1_100)).toEqual({ at: 1_300 });
  expect(plan([1_000], 1_300)).toEqual({ run: true });
  expect(plan([1_000, 1_200], 1_400)).toEqual({ at: 1_500 });
});

test("runs at the latest maxWait after the first change", () => {
  const arrivals = [1_000, 1_250, 1_500, 1_750, 2_000, 2_250, 2_500, 2_750];
  expect(plan(arrivals, 2_900)).toEqual({ at: 3_000 });
  expect(plan([...arrivals, 3_000], 3_000)).toEqual({ run: true });
});

test("arrival order does not matter; the policy can be given", () => {
  expect(plan([1_200, 1_000], 1_000, { quietMs: 50, maxWaitMs: 100 })).toEqual({
    at: 1_100,
  });
});
