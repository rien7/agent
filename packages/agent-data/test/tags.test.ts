import { expect, test } from "bun:test";
import { touched } from "../src/core/index.ts";

const subs = [
  { id: "week", tags: ["reminders"] },
  { id: "one", tags: ["reminders/r1"] },
  { id: "asks", tags: ["inbox:stream/s1"] },
];

test("touched: subscriptions with a changed tag, in order, by exact name", () => {
  expect(touched(subs, ["reminders", "reminders/r1"]).map((s) => s.id)).toEqual(
    ["week", "one"],
  );
  expect(touched(subs, ["reminders", "reminders/r2"]).map((s) => s.id)).toEqual(
    ["week"],
  );
  expect(touched(subs, ["remind"])).toEqual([]);
  expect(touched(subs, [])).toEqual([]);
});
