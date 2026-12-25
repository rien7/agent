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
