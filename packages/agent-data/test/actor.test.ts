import { expect, test } from "bun:test";
import { actorKind, addActors, sameActor } from "../src/core/index.ts";

test("actors have a kind and compare by kind and id", () => {
  expect(actorKind({ agent: "a1" })).toBe("agent");
  expect(actorKind({ person: "p1" })).toBe("person");
  expect(actorKind({ plugin: "reminders" })).toBe("plugin");
  expect(sameActor({ person: "p1" }, { person: "p1" })).toBe(true);
  expect(sameActor({ person: "x" }, { agent: "x" })).toBe(false);
});

test("addActors keeps each actor once, in the order first seen", () => {
  expect(
    addActors(
      [{ person: "p1" }],
      [{ agent: "a1" }, { person: "p1" }, { agent: "a1" }],
    ),
  ).toEqual([{ person: "p1" }, { agent: "a1" }]);
});
