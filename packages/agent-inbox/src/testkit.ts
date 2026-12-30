/**
 * Conformance suites. Framework-free: pass your runner's `test`.
 *
 *   storeContract((name, fn) => test(name, fn), (o) => createMyStore(o));
 *   bridgeContract((name, fn) => test(name, fn), () => ({ bridge, target }));
 *
 * `storeContract` runs the inbox's own rules over the store, so a backend
 * that passes behaves like every other. `make` is given `StoreOptions` to
 * pass on.
 */

import type { Bridge, BridgeState, BridgeTarget } from "./bridges.ts";
import { createInbox, type IngestInput } from "./inbox.ts";
import { createMemoryStore } from "./store/memory.ts";
import type { InboxStore, InboxTx, StoreOptions } from "./store/types.ts";
import type { Delivery, Stream } from "./types.ts";

type Register = (name: string, fn: () => Promise<void>) => void;

function eq(actual: unknown, expected: unknown, what: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
}
function ok(cond: unknown, what: string): void {
  if (!cond) throw new Error(what);
}
async function rejects(p: Promise<unknown>, what: string): Promise<void> {
  try {
    await p;
  } catch {
    return;
  }
  throw new Error(`${what}: expected a rejection`);
}

const pair: Stream = {
  id: "s1",
  kind: "chat",
  members: [
    { id: "p", kind: "person", name: "P" },
    { id: "a", kind: "agent" },
  ],
  bindings: [{ bridge: "tg", chat: "123" }],
};

export function storeContract(
  register: Register,
  make: (options?: StoreOptions) => Promise<InboxStore> | InboxStore,
): void {
  const setup = async () => {
    let n = 0;
    let t = Date.parse("2026-12-25T10:00:00.000Z");
    const inbox = createInbox({
      store: await make(),
      id: () => `id${++n}`,
      now: () => {
        t += 1000;
        return new Date(t).toISOString();
      },
    });
    await inbox.saveStream(pair);
    return inbox;
  };

  register("streams: save, read back, bindings and membership", async () => {
    const store = await make();
    await store.transaction(async (tx) => {
      await tx.saveStream({ ...pair, title: "t", settle: "done" });
      const st = await tx.stream("s1");
      eq(st?.seq, 0, "new stream seq");
      eq(st?.title, "t", "title");
      eq(st?.settle, "done", "settle");
      eq(await tx.bound("tg", "123", null), "s1", "bound chat");
      eq(await tx.bound("tg", "123", "x"), null, "thread is its own binding");
      eq(await tx.streamsOf("a"), ["s1"], "streamsOf");
      await tx.saveStream({
        ...pair,
        members: [pair.members[0] as Stream["members"][0]],
      });
      eq(await tx.streamsOf("a"), [], "membership replaced");
    });
  });

  register("entries: how one wakes is kept, and counted by how", async () => {
    const store = await make();
    const inbox = createInbox({ store });
    const clock = { id: "clock", kind: "system" as const };
    await inbox.saveStream({ ...pair, members: [...pair.members, clock] });
    const post = (text: string, wake?: "auto" | "screen" | "never") =>
      inbox.append(
        "s1",
        {
          author: "clock",
          kind: "event",
          body: { text },
          ...(wake ? { wake } : {}),
        },
        { basis: null },
      );
    await post("due", "auto");
    await post("maybe", "screen");
    await post("later", "never");
    await post("plain");
    const kept = await store.transaction((tx) =>
      tx.entries("s1", { after: 0, limit: 10 }),
    );
    eq(
      kept.map((e) => e.wake ?? null),
      ["auto", "screen", "never", null],
      "kept",
    );
    eq(
      (await inbox.history("s1", { limit: 10 })).map((e) => e.wake ?? null),
      ["auto", "screen", "never", null],
      "shown",
    );
    const [item] = await inbox.list("a");
    // A plain event waits on nobody; the three that say how they wake wait on the reader.
    eq(item?.waitingUnread, 3, "waiting");
    eq(item?.waitingUnreadAs, { auto: 1, screen: 1, never: 1 }, "by how");
    eq(
      item?.waitingUnreadPlainBy,
      { person: 0, agent: 0, system: 0 },
      "the rest",
    );
    const bad = await inbox
      .append(
        "s1",
        {
          author: "clock",
          body: { text: "x" },
          wake: "soon" as unknown as "auto",
        },
        { basis: null },
      )
      .then(
        () => "added",
        (e: Error) => e.message,
      );
    eq(bad, "wake soon is none of auto, screen, never", "an unknown one");
  });

  register("entries: seq order, queries, ids, keys, counts", async () => {
    const inbox = await setup();
    for (const text of ["one", "two", "three"])
      await inbox.ingest({
        bridge: "tg",
        chat: "123",
        externalId: text,
        author: { id: "p", kind: "person" },
        body: { text },
      });
    const r = await inbox.append(
      "s1",
      {
        author: "a",
        body: { text: "four" },
        key: "k",
      },
      { basis: null },
    );
    eq(r.status, "added", "append");
    const h = await inbox.history("s1", { limit: 10 });
    eq(
      h.map((e) => e.seq),
      [1, 2, 3, 4],
      "seqs",
    );
    eq(
      (await inbox.history("s1", { after: 1, before: 4, limit: 10 })).map(
        (e) => e.text,
      ),
      ["two", "three"],
      "range",
    );
    eq(
      (await inbox.history("s1", { before: 4, limit: 2 })).map((e) => e.text),
      ["two", "three"],
      "back: the newest before",
    );
    eq(
      (await inbox.earlier("a", "s1", { before: 3, limit: 1 })).entries.map(
        (e) => e.text,
      ),
      ["two"],
      "earlier",
    );
    eq((await inbox.get("id2"))?.text, "two", "by id");
    const dup = await inbox.append(
      "s1",
      {
        author: "a",
        body: { text: "four" },
        key: "k",
      },
      { basis: null },
    );
    eq(dup.status, "duplicate", "same key, same content");
    await rejects(
      inbox.append(
        "s1",
        { author: "a", body: { text: "other" }, key: "k" },
        { basis: null },
      ),
      "same key, other content",
    );
    eq(
      (await inbox.list("a"))[0]?.unread,
      3,
      "speaking regardless (basis null) marks nothing read",
    );
  });

  register(
    "positions: why done and what answered; the last by someone",
    async () => {
      const store = await make();
      const inbox = createInbox({ store });
      await inbox.saveStream(pair);
      const r = await inbox.ingest({
        bridge: "tg",
        chat: "123",
        externalId: "1",
        author: { id: "p", kind: "person" },
        body: { text: "q" },
      });
      eq(r.status === "added" && r.entry.via, "tg", "via");
      await inbox.append("s1", {
        author: "a",
        body: { text: "e" },
        kind: "event",
      });
      await store.transaction(async (tx) => {
        eq((await tx.entry("s1", 1))?.via, "tg", "via, stored");
        eq(await tx.lastBy("s1", "p"), 1, "last by p");
        eq(await tx.lastBy("s1", "a"), 0, "an event is not a message");
        const c = { reader: "a", stream: "s1", seen: 1, told: 1, done: 1 };
        await tx.saveCursor({
          ...c,
          doneReason: "answered",
          doneAnswer: "inbox:entry/x",
        });
        const kept = await tx.cursor("a", "s1");
        eq(
          [kept?.doneReason, kept?.doneAnswer],
          ["answered", "inbox:entry/x"],
          "why done",
        );
        await tx.saveCursor(c);
        eq(await tx.cursor("a", "s1"), c, "no reason any more");
      });
    },
  );

  register("ingest is idempotent and resolves replies", async () => {
    const inbox = await setup();
    const one = {
      bridge: "tg",
      chat: "123",
      externalId: "501",
      author: { id: "p", kind: "person" as const },
      body: { text: "hi" },
    };
    eq((await inbox.ingest(one)).status, "added", "first");
    eq((await inbox.ingest(one)).status, "duplicate", "again");
    const r = await inbox.ingest({
      ...one,
      externalId: "502",
      body: { text: "re" },
      replyTo: "501",
    });
    ok(r.status === "added" && r.entry.replyTo === 1, "reply resolved");
    eq(
      (
        await inbox.ingest({
          ...one,
          externalId: "503",
          kind: "edit",
          target: "nope",
        })
      ).status,
      "ignored",
      "edit of an unknown message",
    );
  });

  register("cursors and the held check", async () => {
    const inbox = await setup();
    await inbox.ingest({
      bridge: "tg",
      chat: "123",
      externalId: "1",
      author: { id: "p", kind: "person" },
      body: { text: "q" },
    });
    const held = await inbox.append("s1", {
      author: "a",
      body: { text: "answer" },
    });
    ok(
      held.status === "held" && held.entries.length === 1,
      "held with the new entry",
    );
    eq((await inbox.cursor("a", "s1")).seen, 1, "held shows, so seen");
    eq(
      (await inbox.append("s1", { author: "a", body: { text: "answer" } }))
        .status,
      "added",
      "then added",
    );
    eq((await inbox.cursor("a", "s1")).seen, 2, "own entry seen");
  });

  register("deliveries: pending, progress, due order", async () => {
    const store = await make();
    await store.transaction(async (tx) => {
      await tx.saveStream(pair);
      const base = {
        stream: "s1",
        bridge: "tg",
        chat: "123",
        state: "pending" as const,
        externalIds: [],
        attempts: 0,
      };
      await tx.addDelivery({ ...base, seq: 2, nextAt: "2026-01-01T00:00:02Z" });
      await tx.addDelivery({ ...base, seq: 1, nextAt: "2026-01-01T00:00:01Z" });
      eq(
        (await tx.due("2026-01-01T00:00:05Z", 10)).map((d) => d.seq),
        [1, 2],
        "due order",
      );
      eq(
        (await tx.due("2026-01-01T00:00:05Z", 1, ["fs", "tg"])).map(
          (d) => d.seq,
        ),
        [1],
        "due to these bridges",
      );
      eq(await tx.due("2026-01-01T00:00:05Z", 9, ["fs"]), [], "not to others");
      eq(await tx.pendingBefore("s1", "tg", "123", 2), true, "earlier pending");
      await tx.saveDelivery({
        ...base,
        seq: 1,
        nextAt: "2026-01-01T00:00:01Z",
        state: "done",
        externalIds: ["9"],
      });
      eq(await tx.pendingBefore("s1", "tg", "123", 2), false, "earlier done");
      eq(
        (await tx.deliveries("s1", 1))[0]?.externalIds,
        ["9"],
        "progress saved",
      );
      await tx.addExternal({
        bridge: "tg",
        chat: "123",
        externalId: "9",
        stream: "s1",
        seq: 1,
      });
      await tx.addExternal({
        bridge: "tg",
        chat: "123",
        externalId: "10",
        stream: "s1",
        seq: 1,
      });
      eq(
        (await tx.externalsOf("s1", 1)).map((r) => r.externalId),
        ["9", "10"],
        "externals in order",
      );
    });
  });

  register("a failed transaction leaves nothing", async () => {
    const store = await make();
    await rejects(
      store.transaction(async (tx) => {
        await tx.saveStream(pair);
        throw new Error("boom");
      }),
      "throws",
    );
    eq(await store.transaction((tx) => tx.stream("s1")), null, "rolled back");
  });

  register("a failed transaction takes every kind of write back", async () => {
    const store = await make();
    const at = "2026-12-25T10:00:00.000Z";
    const later = "2026-12-26T10:00:00.000Z";
    const add = async (tx: InboxTx, stream: string, seq: number) => {
      await tx.insert({
        stream,
        seq,
        rev: await tx.nextRev(),
        id: `${stream}/${seq}`,
        key: `k${seq}`,
        author: { id: "p", kind: "person" },
        at,
        kind: "message",
        body: { text: `${stream} ${seq}` },
      });
      await tx.addExternal({
        bridge: "tg",
        chat: stream,
        externalId: `x${seq}`,
        stream,
        seq,
      });
      await tx.addDelivery(delivery(stream, seq));
    };
    const delivery = (stream: string, seq: number): Delivery => ({
      stream,
      seq,
      bridge: "tg",
      chat: stream,
      state: "pending",
      externalIds: [],
      attempts: 0,
      nextAt: at,
    });
    const cursor = { reader: "a", stream: "s1", seen: 1, told: 1, done: 0 };
    const ids = ["s1", "s2", "s3"];
    /** All that can be read. */
    const all = () =>
      store.transaction(async (tx) => {
        const of = async (id: string) => ({
          stream: await tx.stream(id),
          bound: await tx.bound("tg", id, null),
          entries: await tx.entries(id, { limit: 10 }),
          byId: await tx.byId(`${id}/1`),
          byKey: await tx.byKey(id, "k2"),
          external: await tx.external("tg", id, "x1"),
          externals: await tx.externalsOf(id, 1),
          deliveries: await tx.deliveries(id, 1),
          cursor: await tx.cursor("a", id),
        });
        return JSON.stringify({
          streams: await Promise.all(ids.map(of)),
          of: (await tx.streamsOf("p")).sort(),
          head: await tx.head(),
          changes: await tx.changes(0, 10),
          kept: await tx.kept(0, 10),
          due: await tx.due(later, 10),
          about: await tx.about("s1", 1),
          marks: await tx.marked("m"),
          position: await tx.position("c"),
          other: await tx.position("d"),
          positions: await tx.positions("c"),
        });
      });
    const bind = (id: string, title: string): Stream => ({
      ...pair,
      id,
      title,
      bindings: [{ bridge: "tg", chat: id }],
    });
    await store.transaction(async (tx) => {
      for (const id of ["s1", "s2"]) {
        await tx.saveStream(bind(id, "before"));
        for (const seq of [1, 2]) await add(tx, id, seq);
      }
      await tx.wipe("s2", 1, { at, hash: "h" });
      await tx.saveCursor(cursor);
      await tx.savePosition("c", 1);
      await tx.mark("m", "s1", 1, true);
    });
    const before = await all();
    const writes: Record<string, (tx: InboxTx) => Promise<unknown>> = {
      "a stream": (tx) => tx.saveStream(bind("s1", "after")),
      "a new stream and its entry": async (tx) => {
        await tx.saveStream(bind("s3", "new"));
        await add(tx, "s3", 1);
      },
      "an entry": (tx) => add(tx, "s1", 3),
      "an outside id": (tx) =>
        tx.addExternal({
          bridge: "tg",
          chat: "s1",
          externalId: "x9",
          stream: "s1",
          seq: 1,
        }),
      "a delivery": (tx) =>
        tx.saveDelivery({ ...delivery("s1", 1), state: "done", attempts: 1 }),
      "a cursor": (tx) => tx.saveCursor({ ...cursor, seen: 2 }),
      "a new cursor": (tx) => tx.saveCursor({ ...cursor, stream: "s2" }),
      "a position": (tx) => tx.savePosition("c", 2),
      "a new position": (tx) => tx.savePosition("d", 2),
      "a position gone": (tx) => tx.removePosition("c"),
      "a mark": (tx) => tx.mark("m", "s2", 1, true),
      "a mark gone": (tx) => tx.mark("m", "s1", 1, false),
      "a wipe": (tx) => tx.wipe("s1", 1, { at, hash: "h" }),
      "a purge": async (tx) => ok((await tx.purge(later)).length > 0, "purged"),
      "a stream gone": (tx) => tx.removeStream("s1"),
    };
    const failing = (fns: ((tx: InboxTx) => Promise<unknown>)[]) =>
      store.transaction(async (tx) => {
        for (const fn of fns) await fn(tx);
        throw new Error("boom");
      });
    for (const [what, fn] of Object.entries(writes)) {
      const p = failing([fn]).catch((e: Error) => e.message);
      eq(await p, "boom", what);
      eq(await all(), before, `${what}: taken back`);
    }
    // One over the other, too.
    const p = failing(Object.values(writes)).catch((e: Error) => e.message);
    eq(await p, "boom", "all of them");
    eq(await all(), before, "all of them: taken back");
    // And the record goes on from where it was.
    await store.transaction((tx) => add(tx, "s1", 3));
    eq((await store.transaction((tx) => tx.stream("s1")))?.seq, 3, "goes on");
  });

  register("the change log: rev across streams, head, positions", async () => {
    const store = await make();
    const inbox = createInbox({ store });
    await inbox.saveStream(pair);
    await inbox.saveStream({ ...pair, id: "s2", bindings: [] });
    eq(await inbox.head(), 0, "empty head");
    await inbox.append("s1", { author: "p", body: { text: "a" } });
    await inbox.append("s2", { author: "p", body: { text: "b" } });
    await inbox.append(
      "s1",
      { author: "a", body: { text: "c" } },
      { basis: null },
    );
    const all = await inbox.changes();
    eq(
      all.entries.map((e) => [e.stream, e.seq, e.rev, e.body.text]),
      [
        ["s1", 1, 1, "a"],
        ["s2", 1, 2, "b"],
        ["s1", 2, 3, "c"],
      ],
      "rev order across streams",
    );
    eq(all.through, 3, "through");
    const page = await inbox.changes({ after: 1, limit: 1 });
    eq(
      page.entries.map((e) => e.rev),
      [2],
      "after and limit",
    );
    eq(page.through, 2, "page through");
    eq(
      (await inbox.changes({ after: 3 })).through,
      3,
      "empty page keeps after",
    );
    eq(await inbox.head(), 3, "head");
    eq((await inbox.get(all.entries[0]?.id ?? ""))?.seq, 1, "get still works");
    await rejects(
      store.transaction(async (tx) => {
        await tx.nextRev();
        throw new Error("boom");
      }),
      "throws",
    );
    eq(await inbox.head(), 3, "a rolled-back rev is not taken");
    await store.transaction(async (tx) => {
      eq(await tx.position("c"), null, "no position");
      await tx.savePosition("c", 2);
      await tx.savePosition("c", 3);
      eq(await tx.position("c"), 3, "position saved");
      await tx.savePosition("c", 1);
      eq(await tx.position("c"), 3, "a position only moves forward");
    });
  });

  register(
    "consume: from its position, at least once, across restarts",
    async () => {
      const store = await make();
      const first = createInbox({ store });
      await first.saveStream(pair);
      await first.append("s1", { author: "p", body: { text: "before" } });
      const got: string[] = [];
      const c1 = first.consume("c", (e) => {
        got.push(e.body.text);
      });
      await c1.ready;
      eq(got, [], "a new consumer starts now");
      await first.append("s1", { author: "p", body: { text: "one" } });
      await c1.ready;
      await until(() => got.length === 1, "live entry");
      c1.close();
      // Written while no consumer ran: the next one starts where it stopped.
      await first.append("s1", { author: "p", body: { text: "two" } });
      const second = createInbox({ store });
      let fail = true;
      const errors: boolean[] = [];
      const c2 = second.consume(
        "c",
        (e) => {
          if (e.body.text === "two" && fail) {
            fail = false;
            throw new Error("not yet");
          }
          got.push(e.body.text);
        },
        { onError: (_e, _entry, skipped) => errors.push(skipped), everyMs: 5 },
      );
      await c2.ready;
      eq(errors, [false], "a failure is retried, not skipped");
      await until(() => got.length === 2, "retried");
      eq(got, ["one", "two"], "caught up in order");
      c2.close();
      const all: string[] = [];
      const c3 = second.consume(
        "all",
        (e) => {
          all.push(e.body.text);
        },
        { from: "start" },
      );
      await c3.ready;
      eq(all, ["before", "one", "two"], "from start");
      c3.close();
      const stuck: boolean[] = [];
      const c4 = second.consume(
        "stuck",
        () => {
          throw new Error("never");
        },
        {
          from: "start",
          maxFailures: 2,
          everyMs: 5,
          onError: (_e, _x, s) => stuck.push(s),
        },
      );
      await c4.ready;
      eq(stuck, [false], "a failure stops the drain");
      await until(() => stuck.length === 6, "skips");
      c4.close();
      eq(stuck, [false, true, false, true, false, true], "skipped after 2");
      eq(
        await store.transaction((tx) => tx.position("stuck")),
        3,
        "skipped entries are passed",
      );
    },
  );

  /** `one` … `three` from the chat, each sent on to another; and a clock. */
  const forwarding = async () => {
    const store = await make();
    let t = Date.parse("2026-12-25T10:00:00.000Z");
    const clock = {
      on(days: number) {
        t += days * 86_400_000;
      },
    };
    const now = () => new Date(t).toISOString();
    const inbox = createInbox({ store, now });
    await inbox.saveStream({
      ...pair,
      bindings: [...pair.bindings, { bridge: "fs", chat: "9" }],
    });
    const say = (text: string, more: Partial<IngestInput> = {}) =>
      inbox.ingest({
        bridge: "tg",
        chat: "123",
        externalId: text,
        author: { id: "p", kind: "person" },
        body: { text },
        ...more,
      });
    for (const text of ["one", "two", "three"]) await say(text);
    const fs: Bridge = {
      id: "fs",
      limits: { maxChars: 1_000 },
      send: async (_target, _part, { key }) => ({ externalId: key }),
    };
    return { store, inbox, say, clock, now, fs };
  };

  register("wipe: the content goes, the place, ids and log stay", async () => {
    const { inbox, say, now, fs } = await forwarding();
    eq(await inbox.wipe("s1", 1), false, "still to be sent");
    eq((await inbox.kept())[0]?.entry.body.text, "one", "nothing was done");
    await inbox.sync([fs]);
    const sent = await inbox.kept({ after: 1, limit: 1 });
    eq(
      sent.map((k) => [k.entry.rev, k.deliveries.map((d) => d.state)]),
      [[2, ["done"]]],
      "kept: from where, how many, and where it was sent",
    );
    const before = (await inbox.changes()).entries;
    eq(await inbox.wipe("s1", 1), true, "wiped");
    eq(await inbox.wipe("s1", 1), true, "wiped already");
    eq(await inbox.wipe("s1", 9), false, "no such entry");
    eq(await inbox.wipe("s9", 1), false, "no such stream");
    eq(
      (await inbox.kept()).map((k) => k.entry.seq),
      [2, 3],
      "not kept",
    );
    const { entries, through } = await inbox.changes();
    eq(through, 3, "no new rev");
    const [gone] = entries;
    eq(
      { ...gone, wiped: undefined },
      { ...before[0], body: { text: "" }, wiped: undefined },
      "the rest is as it was",
    );
    eq(gone?.wiped?.at, now(), "when");
    eq(entries.slice(1), before.slice(1), "the others are as they were");
    const view = await inbox.get(gone?.id ?? "");
    eq([view?.text, view?.wiped], ["", true], "as readers see it");

    const again = await say("one");
    ok(again.status === "duplicate" && again.same, "the same, sent again");
    const other = await say("else", { externalId: "one" });
    ok(other.status === "duplicate" && !other.same, "another under its id");
    const kept = await say("two");
    ok(kept.status === "duplicate" && kept.same, "one that is still here");

    const reply = await say("re", { replyTo: "one" });
    ok(reply.status === "added" && reply.entry.replyTo === 1, "answered");
    const edit = await say("now", { kind: "edit", target: "one" });
    ok(edit.status === "added" && edit.entry.target === 1, "changed");
    eq((await inbox.get(gone?.id ?? ""))?.text, "now", "says the change");
  });

  register("wipe: a key is still used once", async () => {
    const inbox = await setup();
    const post = (text: string) =>
      inbox.append(
        "s1",
        { author: "a", body: { text }, key: "k" },
        { basis: null, deliver: [] },
      );
    await post("said");
    eq(await inbox.wipe("s1", 1), true, "wiped");
    eq((await post("said")).status, "duplicate", "the same content");
    await rejects(post("other"), "other content");
  });

  register(
    "purge: what was wiped before a time goes with its ids, but not what a kept entry changes",
    async () => {
      const { store, inbox, say, clock, now, fs } = await forwarding();
      await say("two, now", { kind: "edit", target: "two" });
      await inbox.sync([fs]);
      await inbox.wipe("s1", 1);
      await inbox.wipe("s1", 2);
      clock.on(1);
      await inbox.wipe("s1", 3);
      const day = now();
      eq(await inbox.purge({ wipedBefore: day }), 1, "one went");
      eq(
        (await inbox.changes()).entries.map((e) => e.seq),
        [2, 3, 4],
        "the changed one and the later one stay",
      );
      eq(await inbox.refs("s1", 1), [], "no outside ids");
      await store.transaction(async (tx) => {
        eq(await tx.deliveries("s1", 1), [], "no deliveries");
        eq(await tx.entry("s1", 1), null, "no entry");
        eq((await tx.entry("s1", 3))?.seq, 3, "by seq past a gap");
      });
      eq((await say("one")).status, "added", "taken as new");
      eq((await inbox.head()) > 4, true, "revs go on");
      eq((await inbox.stream("s1"))?.seq, 5, "seqs go on");
      await inbox.sync([fs]);
      // The edit failed (that bridge has none), so nothing waits for it.
      eq(await inbox.wipe("s1", 4), true, "the change is wiped too");
      clock.on(1);
      eq(await inbox.purge({ wipedBefore: now() }), 3, "then all go");
    },
  );

  register("removeStream: nothing of it is left", async () => {
    const { store, inbox, say } = await forwarding();
    await inbox.saveStream({ ...pair, id: "s2", bindings: [] });
    await inbox.append("s2", { author: "p", body: { text: "stays" } });
    await inbox.seen("a", "s1", 2);
    await store.transaction((tx) => tx.mark("m", "s1", 1, true));
    await inbox.removeStream("s1");
    await inbox.removeStream("s1");
    eq(await inbox.stream("s1"), null, "no stream");
    eq(await inbox.bound({ bridge: "tg", chat: "123" }), null, "not bound");
    eq(
      (await inbox.streams("p")).map((s) => s.id),
      ["s2"],
      "no membership",
    );
    eq(
      (await inbox.changes()).entries.map((e) => e.body.text),
      ["stays"],
      "no entries",
    );
    await store.transaction(async (tx) => {
      eq(await tx.external("tg", "123", "one"), null, "no outside ids");
      eq(await tx.due("9999", 9), [], "nothing to send");
      eq(await tx.cursor("a", "s1"), null, "no positions");
      eq(await tx.marked("m"), [], "no marks");
    });
    await inbox.saveStream(pair);
    const r = await say("one");
    ok(r.status === "added" && r.entry.seq === 1, "made again, it is new");
    ok(r.status === "added" && r.entry.rev === 5, "but not in the log");
  });

  register(
    "unbind: the bridge is gone, and what it was owed fails",
    async () => {
      const { store, inbox, say, fs } = await forwarding();
      const failed: string[] = [];
      inbox.on((e) => {
        if (e.kind === "sync_failed")
          failed.push(`${e.delivery.seq} ${e.delivery.reason}`);
      });
      await inbox.sync([fs], { limit: 1 });
      await inbox.saveStream({
        ...pair,
        id: "s2",
        bindings: [{ bridge: "fs", chat: "10" }],
      });
      await inbox.unbind("fs", "gone");
      eq(failed.sort(), ["2 gone", "3 gone"], "told of each");
      eq(
        (await inbox.stream("s1"))?.bindings,
        pair.bindings,
        "the other stays",
      );
      eq((await inbox.stream("s2"))?.bindings, [], "from every stream");
      await store.transaction(async (tx) => {
        eq(await tx.boundTo("fs"), [], "bound to none");
        eq(await tx.boundTo("tg"), ["s1"], "bound to");
      });
      eq((await inbox.sync([fs])).sent, 0, "nothing is sent any more");
      await say("four");
      eq(await inbox.wipe("s1", 4), true, "nor owed");
    },
  );

  register("unattached: what no kept entry has", async () => {
    const { inbox, say, fs } = await forwarding();
    const file = (uri: string) => ({ name: uri, uri });
    await say("a", { body: { text: "", attachments: [file("x"), file("y")] } });
    await say("b", { body: { text: "", attachments: [file("y")] } });
    await inbox.sync([fs]);
    const free = () => inbox.unattached(["x", "y", "z"], (uris) => uris);
    eq(await free(), ["z"], "never named");
    await inbox.wipe("s1", 4);
    eq(await free(), ["x", "z"], "one of two has it still");
    await inbox.wipe("s1", 5);
    eq(await free(), ["x", "y", "z"], "none has");
    // What comes from elsewhere while it is being decided waits.
    const order: string[] = [];
    let begin = () => {};
    const begun = new Promise<void>((r) => {
      begin = r;
    });
    const dropping = inbox.unattached(["x"], async (uris) => {
      begin();
      await new Promise((r) => setTimeout(r, 20));
      order.push(`dropped ${uris}`);
    });
    await begun;
    const coming = say("c", {
      body: { text: "", attachments: [file("x")] },
    }).then(() => order.push("came"));
    await Promise.all([dropping, coming]);
    eq(order, ["dropped x", "came"], "no entry comes in between");
    await rejects(
      inbox.unattached([], () => {
        throw new Error("boom");
      }),
      "what `use` throws is thrown",
    );
  });

  register(
    "about: an entry and the replies to it, as they read now",
    async () => {
      const inbox = await setup();
      const say = (text: string, over: object = {}) =>
        inbox.append(
          "s1",
          { author: "p", body: { text }, ...over },
          { basis: null },
        );
      await say("one");
      await say("two");
      await say("yes", { replyTo: 1 });
      await say("no", { replyTo: 2 });
      await say("ONE", { kind: "edit", target: 1 });
      await say("YES", { kind: "edit", target: 3 });
      await say("oh", { replyTo: 1 });
      await say("", { kind: "retract", target: 7 });
      const at = await inbox.about("s1", 1);
      eq(at?.entry.text, "ONE", "the entry, edited");
      eq(
        at?.replies.map((r) => [r.seq, r.text, r.retracted ?? false]),
        [
          [3, "YES", false],
          [7, "", true],
        ],
        "its replies, in order",
      );
      eq((await inbox.about("s1", 4))?.replies, [], "no replies");
      eq(await inbox.about("s1", 99), null, "no such entry");
      eq(
        await inbox.about("s1", 5),
        null,
        "an edit is part of what it changes",
      );
      eq(await inbox.about("s1", 8), null, "so is taking back");
      eq(await inbox.about("none", 1), null, "no such stream");
    },
  );

  register("marked: a set kept by a rule, from the record", async () => {
    let n = 0;
    const store = await make();
    const inbox = createInbox({ store, id: () => `id${++n}` });
    // Another process on the same record.
    const other = createInbox({ store, id: () => `other${++n}` });
    await inbox.saveStream(pair);
    await inbox.saveStream({ ...pair, id: "s2", bindings: [] });
    await inbox.saveStream({
      id: "s3",
      kind: "chat",
      members: [{ id: "q", kind: "person" }],
      bindings: [],
    });
    let asked = 0;
    const rule = {
      name: "open",
      may: (e: { body: { text: string } }) => e.body.text !== "never?",
      has: ({
        entry,
        replies,
      }: {
        entry: { text: string };
        replies: { text: string }[];
      }) => {
        asked++;
        return entry.text.endsWith("?") && replies.every((r) => !r.text);
      },
    };
    const say = (stream: string, text: string, over: object = {}, by = inbox) =>
      by.append(
        stream,
        { author: stream === "s3" ? "q" : "p", body: { text }, ...over },
        { basis: null },
      );
    const open = async (
      of: Parameters<typeof inbox.marked>[1] = { member: "a" },
      by = inbox,
    ) =>
      (await by.marked(rule, of)).map((m) => `${m.stream.id}/${m.entry.seq}`);
    eq(await open(), [], "an empty record");
    // From before anyone asked, and more than one page back.
    await say("s1", "first?");
    await say("s1", "second?");
    for (let i = 0; i < 450; i++) await say("s1", `line ${i}`);
    await say("s2", "third?");
    await say("s2", "never?");
    await say("s3", "not theirs?");
    eq((await open()).sort(), ["s1/1", "s1/2", "s2/1"], "a member's streams");
    eq(await open({ stream: "s1" }), ["s1/1", "s1/2"], "one stream");
    eq(await open({ stream: "s3" }), ["s3/1"], "another");
    eq(await open({ stream: "none" }), [], "no such stream");
    eq(await open({ member: "nobody" }), [], "no such member");
    asked = 0;
    await open();
    eq(asked, 3, "only what is in the set is read again");

    await say("s1", "yes", { replyTo: 1 });
    eq(await open({ stream: "s1" }), ["s1/2"], "answered");
    await say("s1", "second", { kind: "edit", target: 2 });
    eq(await open({ stream: "s1" }), [], "changed, long after");
    await say("s1", "second??", { kind: "edit", target: 2 });
    eq(await open({ stream: "s1" }), ["s1/2"], "and back");
    // Whoever wrote it, and whoever asks.
    await say("s2", "yes", { replyTo: 1 }, other);
    eq(await open(), ["s1/2"], "written elsewhere");
    await say("s2", "still never?", { kind: "edit", target: 2 });
    await say("s2", "more?");
    const [a, b] = await Promise.all([open(), open(undefined, other)]);
    eq(a.sort(), ["s1/2", "s2/5"], "two at once");
    eq(b.sort(), a, "see the same");

    // What was forgotten is in no set, and says nothing in the log.
    await inbox.wipe("s2", 5);
    eq(await open(), ["s1/2"], "wiped");
    await say("s2", "last?");
    await inbox.wipe("s2", 6);
    await inbox.purge({ wipedBefore: "9999" });
    eq(await open(), ["s1/2"], "purged before it was looked at");
    // What answered or changed one says so no more, in no entry of the log either.
    await say("s2", "really?"); // 7
    await say("s2", "yes", { replyTo: 7 });
    await say("s2", "asked?"); // 9
    await say("s2", "told", { kind: "edit", target: 9 });
    await say("s2", "so?"); // 11
    await say("s2", "", { replyTo: 11 });
    await say("s2", "yes", { kind: "edit", target: 12 });
    eq(await open({ stream: "s2" }), [], "answered or changed");
    await inbox.wipe("s2", 8);
    eq(await open({ stream: "s2" }), ["s2/7"], "an answer wiped");
    await inbox.wipe("s2", 13);
    eq(await open({ stream: "s2" }), ["s2/7", "s2/11"], "an answer's change");
    await inbox.wipe("s2", 10);
    eq(await open({ stream: "s2" }), ["s2/7", "s2/11"], "a wiped change");
    eq(await inbox.purge({ wipedBefore: "9999" }), 3, "and all purged");
    eq(
      await open({ stream: "s2" }),
      ["s2/7", "s2/9", "s2/11"],
      "a purged change",
    );
    await inbox.removeStream("s2");
    await inbox.removeStream("s1");
    eq(await open(), [], "removed");
    await inbox.saveStream(pair);
    await say("s1", "no");
    await say("s1", "again?");
    eq(await open(), ["s1/2"], "made again");
  });

  register(
    "marked: `has` is asked only of what `may` lets by, wiped or not",
    async () => {
      const inbox = await setup();
      // Nothing is to be sent, so it can be wiped.
      await inbox.saveStream({ ...pair, bindings: [] });
      const say = (over: object) =>
        inbox.append(
          "s1",
          { author: "p", body: { text: "x" }, ...over } as never,
          { basis: null },
        );
      const with_ = (n: unknown) => ({ body: { text: "x", data: { n } } });
      const rule = {
        name: "strict",
        may: (e: { body: { data?: Record<string, unknown> } }) =>
          Array.isArray(e.body.data?.n),
        has: ({ entry }: { entry: { data?: Record<string, unknown> } }) => {
          if (!Array.isArray(entry.data?.n)) throw new Error("asked of any");
          return entry.data.n.length > 0;
        },
      };
      const set = async () =>
        (await inbox.marked(rule, { member: "a" })).map((m) => m.entry.seq);
      await say(with_([1])); // 1
      await say(with_([1])); // 2
      await say({}); // 3
      await say({ ...with_([2]), kind: "edit", target: 2 }); // 4
      await say({ kind: "edit", target: 3 }); // 5
      await say({ replyTo: 1 }); // 6
      await inbox.wipe("s1", 3);
      eq(await set(), [1, 2], "one wiped before it was looked at");
      for (const seq of [1, 2]) await inbox.wipe("s1", seq);
      eq(await set(), [2], "what a change says stands for what was wiped");
      await inbox.wipe("s1", 6);
      await say({ replyTo: 1 });
      eq(await set(), [2], "an answer to a wiped one");
      await inbox.wipe("s1", 4);
      eq(await set(), [], "nothing left");
    },
  );

  register(
    "marked: what waits to be looked at again does not pile up",
    async () => {
      let n = 0;
      const store = await make();
      const inbox = createInbox({ store, id: () => `id${++n}` });
      await inbox.saveStream({ ...pair, bindings: [] });
      await inbox.saveStream({ ...pair, id: "s2", bindings: [] });
      const rule = (name: string) => ({
        name,
        may: (e: { body: { text: string } }) => e.body.text === "q",
        has: ({ replies }: { replies: { text: string }[] }) =>
          replies.every((r) => !r.text),
      });
      const rows = (name: string) =>
        store.transaction(async (tx) => (await tx.marked(name)).length);
      const said = (stream: string, text: string, replyTo?: number) =>
        inbox.append(
          stream,
          {
            author: "p",
            body: { text },
            ...(replyTo === undefined ? {} : { replyTo }),
          },
          { basis: null },
        );
      await said("s1", "q");
      await said("s1", "a", 1);
      await said("s1", "no question");
      await said("s1", "a", 3);
      for (const name of ["old", "new"])
        await inbox.marked(rule(name), { stream: "s1" });
      await inbox.wipe("s1", 2);
      await inbox.wipe("s1", 4);
      // Asked for another stream, all that waits is looked at.
      eq(await inbox.marked(rule("new"), { stream: "s2" }), [], "none there");
      eq(await rows("mark:new"), 0, "nothing waits");
      eq(await rows("set:new"), 1, "only what is of the set");
      eq(await rows("mark:old"), 2, "waiting where nobody asked");

      // More than may wait, for both: many answers forgotten at once.
      const seq = 5;
      await store.transaction(async (tx) => {
        for (let i = 0; i < 1_002; i++) {
          await tx.insert({
            stream: "s1",
            seq: seq + i,
            rev: await tx.nextRev(),
            id: `many${i}`,
            author: { id: "p", kind: "person" },
            at: "2026-12-25T10:00:00.000Z",
            kind: "message",
            body: { text: i % 2 ? "a" : "q" },
            ...(i % 2 ? { replyTo: seq + i - 1 } : {}),
          });
          if (i % 2)
            await tx.wipe("s1", seq + i, {
              at: "2026-12-25T10:00:00.000Z",
              hash: "h",
            });
        }
      });
      eq(await inbox.purge({ wipedBefore: "9999" }), 503, "purged");
      for (const name of ["old", "new"]) {
        eq(await rows(`mark:${name}`), 0, `${name}: nothing waits`);
        eq(await rows(`set:${name}`), 0, `${name}: let go`);
        eq(
          await inbox.position(`mark:${name}`),
          null,
          `${name}: and its place`,
        );
      }
      await said("s1", "q");
      eq(
        (await inbox.marked(rule("new"), { stream: "s1" })).length,
        503,
        "made anew, complete",
      );
      await said("s1", "a", 1);
      await inbox.wipe("s1", seq + 1_003);
      eq(await rows("mark:old"), 0, "one let go is left alone");
      eq(await rows("mark:new"), 1, "the other goes on");
    },
  );

  register("marked: no name of a set is in the way of another's", async () => {
    const inbox = await setup();
    await inbox.saveStream({ ...pair, bindings: [] });
    const rule = (name: string, text: string) => ({
      name,
      may: (e: { body: { text: string } }) => e.body.text === text,
      has: ({ replies }: { replies: { text: string }[] }) =>
        replies.every((r) => !r.text),
    });
    const rules = [
      rule("x", "q"),
      rule("mark:x", "w"),
      rule("set:x", "e"),
      rule("mark:mark:x", "r"),
    ];
    const say = (text: string, replyTo?: number) =>
      inbox.append(
        "s1",
        {
          author: "p",
          body: { text },
          ...(replyTo === undefined ? {} : { replyTo }),
        },
        { basis: null },
      );
    const sets = async () => {
      const out: number[][] = [];
      for (const r of rules)
        out.push(
          (await inbox.marked(r, { stream: "s1" })).map((m) => m.entry.seq),
        );
      return out;
    };
    for (const text of ["q", "w", "e", "r"]) await say(text);
    eq(await sets(), [[1], [2], [3], [4]], "each its own");
    for (const seq of [1, 2, 3, 4]) await say("a", seq);
    eq(await sets(), [[], [], [], []], "answered");
    for (const seq of [5, 6, 7, 8]) await inbox.wipe("s1", seq);
    eq(await sets(), [[1], [2], [3], [4]], "each looked at again");
    eq(await sets(), [[1], [2], [3], [4]], "and kept");
    let refused = false;
    try {
      inbox.consume("mark:x", () => {}).close();
    } catch {
      refused = true;
    }
    ok(refused, "a consumer cannot take the place of a set");
  });

  register("position: a consumer's, and none", async () => {
    const inbox = await setup();
    await inbox.append("s1", { author: "p", body: { text: "a" } });
    eq(await inbox.position("c"), null, "none");
    const c = inbox.consume("c", () => {}, { from: "start" });
    await c.ready;
    c.close();
    eq(await inbox.position("c"), 1, "after what it handled");
  });

  register("firstRev: where an unused record starts", async () => {
    // More than 32 bits: a time in ms.
    const firstRev = 1_800_000_000_000;
    const store = await make({ firstRev });
    const inbox = createInbox({ store });
    eq(await inbox.head(), firstRev - 1, "head of an empty one");
    await inbox.saveStream(pair);
    const r = await inbox.append("s1", { author: "p", body: { text: "a" } });
    ok(r.status === "added" && r.entry.rev === firstRev, "the first rev");
    eq((await inbox.changes()).through, firstRev, "the log");
    const c = inbox.consume("c", () => {}, { from: "start" });
    await c.ready;
    c.close();
    eq(await inbox.position("c"), firstRev, "positions");
    for (const bad of [0, 1.5, Number.NaN])
      await rejects((async () => make({ firstRev: bad }))(), `firstRev ${bad}`);
  });
}

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out: ${what}`);
}

export interface BridgeFixture {
  bridge: Bridge;
  target: BridgeTarget;
  /** Someone `open` can reach; needed when the bridge has `open`. */
  peer?: string;
  /** The other side of `target`, driven by the test; needed when the bridge has `connect`. */
  other?: {
    /** Someone there writes a message. */
    say(text: string): Promise<void>;
    /** They read up to a message sent to them; absent: this platform has no receipts. */
    read?(externalId: string): Promise<void>;
    /** Whether they were told that this message of theirs was read here; needed when the bridge has `read`. */
    wasRead?(externalId: string): boolean | Promise<boolean>;
    /** They start, or stop, working on a reply; absent: this platform does not tell. */
    status?(state: BridgeState): Promise<void>;
  };
}

/** For bridge adapters (against a sandbox chat or a fake of the service). */
export function bridgeContract(
  register: Register,
  make: () => Promise<BridgeFixture> | BridgeFixture,
): void {
  register("limits and ids", async () => {
    const { bridge, target } = await make();
    ok(bridge.id.length > 0, "id");
    ok(
      Number.isFinite(bridge.limits.maxChars) && bridge.limits.maxChars > 0,
      "maxChars",
    );
    const a = await bridge.send(
      target,
      { text: "contract: one" },
      { key: "contract:1" },
    );
    const b = await bridge.send(
      target,
      { text: "contract: two" },
      { key: "contract:2" },
    );
    ok(
      typeof a.externalId === "string" && a.externalId.length > 0,
      "an external id",
    );
    ok(a.externalId !== b.externalId, "distinct ids");
    if (bridge.edit)
      await bridge.edit(
        target,
        [a.externalId],
        [{ text: "contract: one (edited)" }],
      );
    if (bridge.retract) await bridge.retract(target, [b.externalId]);
  });

  register("open gives a chat that takes messages", async () => {
    const { bridge, peer } = await make();
    if (!bridge.open) return;
    if (peer === undefined) throw new Error("the fixture needs a `peer`");
    const target = await bridge.open(peer, { title: "contract" });
    ok(target.chat.length > 0, "a chat");
    const { externalId } = await bridge.send(
      target,
      { text: "contract: opened" },
      { key: "contract:open" },
    );
    ok(externalId.length > 0, "an external id there");
  });

  /** The bridge connected to an inbox where `target` is a stream's chat. */
  const connected = async (f: BridgeFixture) => {
    const { bridge, target } = f;
    if (!f.other) throw new Error("the fixture needs `other`");
    const inbox = createInbox({ store: createMemoryStore() });
    const reader = "contract-reader";
    await inbox.saveStream({
      id: "s",
      kind: "chat",
      members: [{ id: reader, kind: "agent" }],
      bindings: [{ bridge: bridge.id, ...target }],
    });
    const reads: { externalId: string; by: string }[] = [];
    const states: BridgeState[] = [];
    const place = new Map<string, unknown>();
    const run = () => {
      const port = inbox.port(bridge.id, {
        kv: {
          get: async (k) => structuredClone(place.get(k)),
          set: async (k, v) => {
            if (v === undefined) place.delete(k);
            else place.set(k, structuredClone(v));
          },
        },
      });
      const ctrl = new AbortController();
      let failed: unknown;
      const ended = (bridge.connect as NonNullable<Bridge["connect"]>)(
        {
          ...port,
          read: async (t, externalId, by) => {
            reads.push({ externalId, by });
            await port.read(t, externalId, by);
          },
          status: (t, state) => {
            states.push(state);
            port.status(t, state);
          },
        },
        ctrl.signal,
      ).catch((e) => {
        failed = e ?? new Error("connect rejected");
      });
      return async () => {
        ctrl.abort();
        await within(ended, "connect resolves once aborted");
        if (failed) throw failed;
      };
    };
    const texts = async () =>
      (await inbox.history("s", { limit: 50 })).map((e) => e.text);
    return { inbox, reader, run, texts, reads, states, other: f.other };
  };

  register(
    "connect: messages come in once, across a dropped connection",
    async () => {
      const f = await make();
      if (!f.bridge.connect) return;
      const { run, texts, other } = await connected(f);
      const stop = run();
      await other.say("contract: in one");
      await untilAsync(async () => (await texts()).length === 1, "the message");
      await stop();
      await other.say("contract: in two");
      const again = run();
      await untilAsync(
        async () => (await texts()).length >= 2,
        "what came while not connected",
      );
      await other.say("contract: in three");
      await untilAsync(async () => (await texts()).length >= 3, "the next one");
      await again();
      eq(
        await texts(),
        ["contract: in one", "contract: in two", "contract: in three"],
        "each once, in order",
      );
    },
  );

  register("connect: read receipts and status reach the port", async () => {
    const f = await make();
    if (!f.bridge.connect) return;
    const { run, reads, states, other } = await connected(f);
    const stop = run();
    if (other.read) {
      const { externalId } = await f.bridge.send(
        f.target,
        { text: "contract: read me" },
        { key: "contract:read" },
      );
      await other.read(externalId);
      await until(
        () => reads.some((r) => r.externalId === externalId && r.by.length > 0),
        "the receipt",
      );
    }
    if (other.status)
      for (const state of ["working", "idle"] as const) {
        await other.status(state);
        await until(() => states.at(-1) === state, `the status ${state}`);
      }
    await stop();
  });

  register("read tells the other side what was read here", async () => {
    const f = await make();
    if (!f.bridge.connect || !f.bridge.read) return;
    const { inbox, reader, run, texts, other } = await connected(f);
    const wasRead = other.wasRead;
    if (!wasRead) throw new Error("the fixture needs `other.wasRead`");
    const stop = run();
    await other.say("contract: did you read this?");
    await untilAsync(async () => (await texts()).length === 1, "the message");
    const id = (await inbox.refs("s", 1))[0]?.externalId as string;
    await inbox.sync([f.bridge], { reader });
    ok(!(await wasRead(id)), "not told before it was read");
    await inbox.seen(reader, "s", 1);
    await inbox.sync([f.bridge], { reader });
    await untilAsync(async () => wasRead(id), "the receipt there");
    // Told again (a retry whose answer was lost), nothing changes.
    await f.bridge.read(f.target, id);
    await stop();
  });
}

async function untilAsync(
  cond: () => Promise<boolean>,
  what: string,
): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out: ${what}`);
}

async function within(p: Promise<unknown>, what: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = await Promise.race([
    p.then(() => false),
    new Promise<boolean>((r) => {
      timer = setTimeout(() => r(true), 5_000);
    }),
  ]);
  clearTimeout(timer);
  if (late) throw new Error(`timed out: ${what}`);
}
