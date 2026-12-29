import { expect, test } from "bun:test";
import { diff, equal, isItems, net } from "../src/core/index.ts";

const r1 = { id: "r1", text: "call", at: "2026-12-30T09:00" };
const r2 = { id: "r2", text: "pay", at: "2026-12-31T09:00" };
const r3 = { id: "r3", text: "book", at: "2027-01-02T09:00" };
const person = { person: "p1" } as const;
const agent = { agent: "a1" } as const;

test("lists diff by id; removed items are as they last were", () => {
  const r2b = { ...r2, text: "pay rent" };
  expect(diff({ items: [r1, r2] }, { items: [r2b, r3] }, [person])).toEqual({
    added: [r3],
    changed: [r2b],
    removed: [r1],
    by: [person],
  });
});

test("equal lists, or a new order alone, are no difference", () => {
  expect(diff({ items: [r1, r2] }, { items: [r1, { ...r2 }] })).toBeNull();
  expect(diff({ items: [r1, r2] }, { items: [r2, r1] })).toBeNull();
  expect(diff({ items: [] }, { items: [] })).toBeNull();
});

test("changed uses deep equality", () => {
  const a = { id: "x", tags: ["a", "b"], meta: { n: 1 } };
  const b = { id: "x", tags: ["a", "b"], meta: { n: 2 } };
  expect(diff({ items: [a] }, { items: [b] })).toEqual({
    added: [],
    changed: [b],
    removed: [],
    by: [],
  });
});

test("single values are sent whole when they differ", () => {
  expect(diff({ count: 1 }, { count: 1 })).toBeNull();
  expect(diff({ count: 1 }, { count: 2 }, [agent])).toEqual({
    value: { count: 2 },
    by: [agent],
  });
  expect(diff(null, { items: [r1] })).toEqual({
    value: { items: [r1] },
    by: [],
  });
  expect(diff({ items: [r1] }, 3)).toEqual({ value: 3, by: [] });
});

test("a list with an id twice throws", () => {
  expect(() => diff({ items: [r1] }, { items: [r1, r1] })).toThrow(
    "duplicate id",
  );
});

test("isItems: only { items } with string ids", () => {
  expect(isItems({ items: [r1] })).toBe(true);
  expect(isItems({ items: [] })).toBe(true);
  expect(isItems({ items: [r1], cursor: "c" })).toBe(false);
  expect(isItems({ items: [{ id: 1 }] })).toBe(false);
  expect(isItems([r1])).toBe(false);
  expect(isItems(null)).toBe(false);
});

test("equal treats data as JSON", () => {
  expect(equal({ a: 1, b: undefined }, { a: 1 })).toBe(true);
  expect(equal({ a: 1 }, { b: 1 })).toBe(false);
  expect(equal([1, [2]], [1, [2]])).toBe(true);
  expect(equal([1, 2], [2, 1])).toBe(false);
  expect(equal([1], { 0: 1 })).toBe(false);
  expect(equal(new Date(5), new Date(5))).toBe(true);
  expect(equal(new Date(5), new Date(6))).toBe(false);
  expect(equal(new Date(5), {})).toBe(false);
  expect(equal(Number.NaN, Number.NaN)).toBe(true);
  expect(equal("1", 1)).toBe(false);
});

test("net: against the result last told, with every actor since", () => {
  const told = { items: [r1, r2] };
  // r2 changed and changed back, r1 removed: one net difference.
  expect(net(told, { items: [r2] }, [person, agent, person], agent)).toEqual({
    tell: { added: [], changed: [], removed: [r1], by: [person, agent] },
  });
  expect(net(told, { items: [r2, r1] }, [person])).toEqual({
    skip: "unchanged",
  });
});

test("net: a difference caused only by the agent itself is not told", () => {
  const now = { items: [r1] };
  expect(net({ items: [] }, now, [agent, agent], agent)).toEqual({
    skip: "own",
  });
  expect(net({ items: [] }, now, [agent])).toEqual({
    tell: { added: [r1], changed: [], removed: [], by: [agent] },
  });
  // No actor recorded: told, since nobody is known to be the agent.
  expect(net({ items: [] }, now, [], agent)).toEqual({
    tell: { added: [r1], changed: [], removed: [], by: [] },
  });
});
