/**
 * Conformance suites. Framework-free: pass your runner's `test`.
 *
 *   storeContract((name, fn) => test(name, fn), () => createMyStore());
 *   channelContract((name, fn) => test(name, fn), () => ({ channel, target }));
 *
 * `storeContract` runs the inbox's own rules over the store, so a backend
 * that passes behaves like every other.
 */

import type { Channel, ChannelTarget } from "./channels.ts";
import { createInbox } from "./inbox.ts";
import type { InboxStore } from "./store/types.ts";
import type { Stream } from "./types.ts";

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
  bindings: [{ channel: "tg", chat: "123" }],
};

export function storeContract(
  register: Register,
  make: () => Promise<InboxStore> | InboxStore,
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

  register("entries: seq order, queries, ids, keys, counts", async () => {
    const inbox = await setup();
    for (const text of ["one", "two", "three"])
      await inbox.ingest({
        channel: "tg",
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

  register("ingest is idempotent and resolves replies", async () => {
    const inbox = await setup();
    const one = {
      channel: "tg",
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
      channel: "tg",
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
        channel: "tg",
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
        channel: "tg",
        chat: "123",
        externalId: "9",
        stream: "s1",
        seq: 1,
      });
      await tx.addExternal({
        channel: "tg",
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
}

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out: ${what}`);
}

export interface ChannelFixture {
  channel: Channel;
  target: ChannelTarget;
}

/** For channel adapters (against a sandbox chat or a fake of the service). */
export function channelContract(
  register: Register,
  make: () => Promise<ChannelFixture> | ChannelFixture,
): void {
  register("limits and ids", async () => {
    const { channel, target } = await make();
    ok(channel.id.length > 0, "id");
    ok(
      Number.isFinite(channel.limits.maxChars) && channel.limits.maxChars > 0,
      "maxChars",
    );
    const a = await channel.send(
      target,
      { text: "contract: one" },
      { key: "contract:1" },
    );
    const b = await channel.send(
      target,
      { text: "contract: two" },
      { key: "contract:2" },
    );
    ok(
      typeof a.externalId === "string" && a.externalId.length > 0,
      "an external id",
    );
    ok(a.externalId !== b.externalId, "distinct ids");
    if (channel.edit)
      await channel.edit(
        target,
        [a.externalId],
        [{ text: "contract: one (edited)" }],
      );
    if (channel.retract) await channel.retract(target, [b.externalId]);
  });
}
