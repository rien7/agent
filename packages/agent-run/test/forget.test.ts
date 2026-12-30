import { expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore,
  type InboxItem,
} from "@rien7/agent-inbox";
import {
  createRun,
  decide,
  defaultWakePolicy,
  emptyWakeState,
  forget,
  memoryRunStore,
  noteScreen,
  noteScreening,
  noteWake,
  park,
  runDefaults,
  tellScreened,
  type WakeState,
} from "../src/index.ts";
import { scriptedDriver } from "../src/testing.ts";

const T0 = Date.parse("2026-12-25T10:00:00.000Z");
const item = (stream: string, over: Partial<InboxItem> = {}): InboxItem => ({
  stream,
  ref: `inbox:stream/${stream}`,
  kind: "chat",
  settle: "read",
  unread: 1,
  untold: 1,
  waiting: 1,
  waitingBy: { person: 1, agent: 0, system: 0 },
  waitingUnread: 1,
  waitingUnreadBy: { person: 1, agent: 0, system: 0 },
  messagesBy: { person: 1, agent: 0, system: 0 },
  mentionsYou: false,
  newestAt: new Date(T0).toISOString(),
  seq: 1,
  seen: 0,
  ...over,
});
const skip = (state: WakeState, stream: string, at?: number) =>
  noteScreen(state, [{ stream, verdict: "skip", from: 1, to: 2 }], at);

test("a stream the inbox no longer lists loses its strikes and its parking; a listed one keeps them", () => {
  const items = [item("a"), item("b"), item("c")];
  let s = emptyWakeState();
  s = noteWake(s, { focus: ["a", "b", "c"], reason: "person" }, items, T0);
  s = park(s, [{ stream: "c", seq: 1 }]);
  const kept = forget(s, [item("a"), item("c")]);
  expect(Object.keys(kept.streams).sort()).toEqual(["a", "c"]);
  // The loop guard still holds the parked one.
  const later = T0 + 60_000;
  expect(decide([item("c")], kept, later, defaultWakePolicy).wake).toBe(
    undefined,
  );
  // Nothing to drop: the same state.
  expect(forget(kept, items)).toBe(kept);
  // The state it was given is as it was.
  expect(Object.keys(s.streams)).toHaveLength(3);
});

test("a screening window ends with the last unread entry it was for", () => {
  const s = noteScreening(emptyWakeState(), ["a", "b", "c"], T0);
  const kept = forget(s, [item("a"), item("b", { unread: 0 })]);
  expect(kept.screening).toEqual({ a: { since: T0 } });
});

test("what was screened out is kept for the streams screened last, whatever the order of the keys", () => {
  let s = emptyWakeState();
  // Whole numbers come first in an object, in their own order.
  for (const [stream, at] of [
    ["9", T0 + 1],
    ["x", T0 + 2],
    ["1", T0 + 3],
    ["y", T0 + 4],
  ] as const)
    s = skip(s, stream, at);
  // One screened again is new again.
  s = skip(s, "9", T0 + 5);
  const kept = forget(s, [], 2);
  expect(Object.keys(kept.screened ?? {}).sort()).toEqual(["9", "y"]);
  expect(kept.screened?.["9"]).toMatchObject({ count: 4, at: T0 + 5 });
  // A note of an earlier version has no date: it goes first.
  expect(Object.keys(forget(skip(kept, "old"), [], 2).screened ?? {})).toEqual(
    Object.keys(kept.screened ?? {}),
  );
});

test("the state stays bounded however many streams come and go", () => {
  let s = emptyWakeState();
  const many = runDefaults.run.keepScreened + 200;
  for (let i = 0; i < many; i++) {
    const it = item(`s${i}`);
    s = forget(s, [it]);
    s = noteScreening(s, [it.stream], T0 + i);
    s = noteWake(s, { focus: [it.stream], reason: "person" }, [it], T0 + i);
    s = skip(s, it.stream, T0 + i);
  }
  s = forget(s, []);
  expect(Object.keys(s.streams)).toHaveLength(0);
  expect(Object.keys(s.screening ?? {})).toHaveLength(0);
  expect(Object.keys(s.screened ?? {})).toHaveLength(
    runDefaults.run.keepScreened,
  );
});

test("a run drops them from what it stored before", async () => {
  const inbox = createInbox({ store: createMemoryStore() });
  await inbox.saveStream({
    id: "s1",
    kind: "chat",
    members: [
      { id: "p", kind: "person" },
      { id: "a", kind: "agent" },
    ],
    bindings: [],
  });
  const store = memoryRunStore();
  store.record = {
    turn: null,
    wake: {
      autoWakes: [],
      streams: { gone: { seen: 4, strikes: 2 } },
      screening: { gone: { since: T0 } },
      screened: { gone: { from: 1, to: 2, count: 2 } },
    },
  };
  const run = createRun({
    reader: "a",
    conversation: "c",
    inbox,
    driver: scriptedDriver(),
    engine: { send: async () => undefined },
    policies: [],
    store,
    tickMs: 0,
    wake: { quietMs: 1, maxWaitMs: 5 },
  });
  await run.start();
  await inbox.append(
    "s1",
    { author: "p", body: { text: "hi" } },
    { basis: null },
  );
  const end = Date.now() + 2_000;
  while (run.current()?.state !== "active") {
    if (Date.now() > end) throw new Error("no turn began");
    await new Promise((r) => setTimeout(r, 3));
  }
  await run.close();
  const wake = store.record?.wake;
  expect(Object.keys(wake?.streams ?? {})).toEqual(["s1"]);
  expect(wake?.screening ?? {}).toEqual({});
  // Not told yet, and there is room: it stays.
  expect(wake?.screened).toEqual({ gone: { from: 1, to: 2, count: 2 } });
});

test("why a screen woke for a stream is kept, newest last and once each, until its turn, or until the stream is gone", () => {
  let s = emptyWakeState();
  for (const why of ["money", "a bill", "money", "1", "2", "3", "4"])
    s = noteScreen(s, [{ stream: "a", verdict: "wake", why }]);
  s = noteScreen(s, [
    { stream: "b", verdict: "wake", why: "people" },
    { stream: "c", verdict: "wake" },
  ]);
  expect(s.woken).toEqual({ a: ["money", "1", "2", "3", "4"], b: ["people"] });
  const told = tellScreened(s, ["a"]);
  expect(told.woken).toEqual({ b: ["people"] });
  expect(forget(told, [item("a")]).woken).toEqual({});
  expect(forget(told, [item("b")])).toBe(told);
});
