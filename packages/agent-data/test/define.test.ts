import { expect, test } from "bun:test";
import {
  type MutationContext,
  mutation,
  query,
  type StandardSchemaLike,
} from "../src/core/index.ts";

/** A synthetic Standard Schema, as zod or valibot would give. */
function schema<T>(): StandardSchemaLike<T> {
  return { "~standard": { validate: (value) => ({ value }) } };
}

test("query keeps its definition and types its input", async () => {
  const due = query("due", {
    input: schema<{ from: string; to: string }>(),
    tags: () => ["reminders"],
    run: (input, { by }) => ({
      items: [{ id: `${input.from}-${input.to}`, by }],
    }),
  });
  expect(due.kind).toBe("query");
  expect(due.tags({ from: "a", to: "b" })).toEqual(["reminders"]);
  expect(
    await due.run({ from: "a", to: "b" }, { by: { person: "p1" } }),
  ).toEqual({
    items: [{ id: "a-b", by: { person: "p1" } }],
  });
});

test("mutation callers default to the agent and are checked", async () => {
  const cancel = mutation("cancel", {
    input: schema<{ id: string }>(),
    run: (input, { actor, changed }) => {
      changed(["reminders", `reminders/${input.id}`]);
      return actor;
    },
  });
  expect(cancel.callers).toEqual(["agent"]);
  const tags: string[][] = [];
  const ctx: MutationContext = {
    actor: { agent: "a1" },
    changed: (t) => tags.push([...t]),
  };
  expect(await cancel.run({ id: "r1" }, ctx)).toEqual({ agent: "a1" });
  expect(tags).toEqual([["reminders", "reminders/r1"]]);

  const both = mutation("cancel", {
    input: schema<{ id: string }>(),
    callers: ["agent", "person", "person"],
    run: () => {},
  });
  expect(both.callers).toEqual(["agent", "person"]);
  expect(() =>
    mutation("x", { input: schema(), callers: [], run: () => {} }),
  ).toThrow("no callers");
  expect(() =>
    // @ts-expect-error: not an actor kind
    mutation("x", { input: schema(), callers: ["host"], run: () => {} }),
  ).toThrow("unknown caller host");
});

test("names are checked", () => {
  const def = { input: schema(), tags: () => [], run: () => null };
  expect(query("reminders.due_soon-2", def).name).toBe("reminders.due_soon-2");
  expect(() => query("", def)).toThrow("invalid name");
  expect(() => query("has space", def)).toThrow("invalid name");
  expect(() =>
    mutation("x".repeat(65), { input: schema(), run: () => {} }),
  ).toThrow("invalid name");
});
