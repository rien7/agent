/**
 * In-memory store, for tests and single-process hosts. Transactions run one
 * at a time; a transaction that throws leaves nothing behind.
 */

import type {
  Cursor,
  Delivery,
  Entry,
  ExternalRef,
  StreamState,
} from "../types.ts";
import {
  type InboxStore,
  type InboxTx,
  revBefore,
  type StoreOptions,
} from "./types.ts";

interface State {
  streams: Map<string, StreamState>;
  /** By seq, in order; some may be gone (`purge`). */
  entries: Map<string, Entry[]>;
  ids: Map<string, [string, number]>;
  externals: Map<string, ExternalRef>;
  deliveries: Delivery[];
  cursors: Map<string, Cursor>;
  rev: number;
  /** Every entry still here, in rev order: [stream, seq]. */
  log: [string, number][];
  positions: Map<string, number>;
}

const empty = (rev: number): State => ({
  streams: new Map(),
  entries: new Map(),
  ids: new Map(),
  externals: new Map(),
  deliveries: [],
  cursors: new Map(),
  rev,
  log: [],
  positions: new Map(),
});

const copy = <T>(v: T): T => structuredClone(v);
const bindingKey = (bridge: string, chat: string, thread: string | null) =>
  JSON.stringify([bridge, chat, thread]);
const dKey = (d: Pick<Delivery, "stream" | "seq" | "bridge" | "chat">) =>
  JSON.stringify([d.stream, d.seq, d.bridge, d.chat]);

export function createMemoryStore({ firstRev }: StoreOptions = {}): InboxStore {
  let state = empty(revBefore(firstRev));
  let chain: Promise<unknown> = Promise.resolve();

  const at = (s: State, stream: string, seq: number): Entry | undefined => {
    const list = s.entries.get(stream) ?? [];
    const e = list[seq - 1];
    return e?.seq === seq ? e : list.find((x) => x.seq === seq);
  };
  /** Take these entries out, with their outside ids and deliveries. */
  const drop = (s: State, stream: string, gone: (seq: number) => boolean) => {
    const list = s.entries.get(stream) ?? [];
    for (const e of list) if (gone(e.seq)) s.ids.delete(e.id);
    s.entries.set(
      stream,
      list.filter((e) => !gone(e.seq)),
    );
    const stays = (x: { stream: string; seq: number }) =>
      x.stream !== stream || !gone(x.seq);
    s.log = s.log.filter(([st, seq]) => stays({ stream: st, seq }));
    s.deliveries = s.deliveries.filter(stays);
    for (const [k, v] of s.externals) if (!stays(v)) s.externals.delete(k);
  };

  const tx = (s: State): InboxTx => ({
    async stream(id) {
      const v = s.streams.get(id);
      return v ? copy(v) : null;
    },
    async lock(id) {
      const v = s.streams.get(id);
      return v ? copy(v) : null;
    },
    async saveStream(stream) {
      const prev = s.streams.get(stream.id);
      s.streams.set(stream.id, {
        ...copy(stream),
        seq: prev?.seq ?? 0,
        lastAt: prev?.lastAt ?? null,
      });
    },
    async bound(bridge, chat, thread) {
      const want = bindingKey(bridge, chat, thread);
      for (const st of s.streams.values())
        for (const b of st.bindings)
          if (bindingKey(b.bridge, b.chat, b.thread ?? null) === want)
            return st.id;
      return null;
    },
    async streamsOf(member) {
      return [...s.streams.values()]
        .filter((st) => st.members.some((m) => m.id === member))
        .map((st) => st.id);
    },
    async boundTo(bridge) {
      return [...s.streams.values()]
        .filter((st) => st.bindings.some((b) => b.bridge === bridge))
        .map((st) => st.id)
        .sort();
    },
    async removeStream(id) {
      drop(s, id, () => true);
      s.entries.delete(id);
      s.streams.delete(id);
      for (const [k, c] of s.cursors) if (c.stream === id) s.cursors.delete(k);
    },
    async insert(entry) {
      const st = s.streams.get(entry.stream);
      if (!st) throw new Error(`no stream ${entry.stream}`);
      if (entry.seq !== st.seq + 1) throw new Error("seq out of order");
      if (s.ids.has(entry.id))
        throw new Error(`duplicate entry id ${entry.id}`);
      const list = s.entries.get(entry.stream) ?? [];
      list.push(copy(entry));
      s.entries.set(entry.stream, list);
      s.ids.set(entry.id, [entry.stream, entry.seq]);
      s.log.push([entry.stream, entry.seq]);
      st.seq = entry.seq;
      st.lastAt = entry.at;
    },
    async nextRev() {
      s.rev += 1;
      return s.rev;
    },
    async changes(after, limit) {
      const out: Entry[] = [];
      for (const [stream, seq] of s.log) {
        const e = at(s, stream, seq);
        if (!e || e.rev <= after) continue;
        out.push(copy(e));
        if (out.length >= limit) break;
      }
      return out;
    },
    async head() {
      return s.rev;
    },
    // One transaction at a time: nobody else writes anyway.
    async holdLog() {},
    async kept(after, limit) {
      const out: Entry[] = [];
      for (const [stream, seq] of s.log) {
        const e = at(s, stream, seq);
        if (!e || e.wiped || e.rev <= after) continue;
        out.push(copy(e));
        if (out.length >= limit) break;
      }
      return out;
    },
    async wipe(stream, seq, wiped) {
      const e = at(s, stream, seq);
      if (!e) return;
      e.body = { text: "" };
      e.wiped = copy(wiped);
    },
    async purge(wipedBefore) {
      let n = 0;
      for (const [stream, list] of s.entries) {
        const changed = new Set(
          list.map((e) => (e.wiped ? undefined : e.target)),
        );
        const gone = new Set(
          list
            .filter(
              (e) => e.wiped && e.wiped.at < wipedBefore && !changed.has(e.seq),
            )
            .map((e) => e.seq),
        );
        if (gone.size > 0) drop(s, stream, (seq) => gone.has(seq));
        n += gone.size;
      }
      return n;
    },
    async entries(stream, q) {
      const after = q.after ?? 0;
      const all = (s.entries.get(stream) ?? []).filter(
        (e) => e.seq > after && (q.before === undefined || e.seq < q.before),
      );
      const ordered = q.desc ? all.reverse() : all;
      return copy(ordered.slice(0, q.limit));
    },
    async entry(stream, seq) {
      const e = at(s, stream, seq);
      return e ? copy(e) : null;
    },
    async byId(id) {
      const where = s.ids.get(id);
      const e = where && at(s, ...where);
      return e ? copy(e) : null;
    },
    async byKey(stream, key) {
      const e = (s.entries.get(stream) ?? []).find((x) => x.key === key);
      return e ? copy(e) : null;
    },
    async count(stream, after, notAuthor) {
      return (s.entries.get(stream) ?? []).filter(
        (e) => e.seq > after && e.author.id !== notAuthor,
      ).length;
    },
    async external(bridge, chat, externalId) {
      const v = s.externals.get(JSON.stringify([bridge, chat, externalId]));
      return v ? copy(v) : null;
    },
    async addExternal(r) {
      const k = JSON.stringify([r.bridge, r.chat, r.externalId]);
      if (s.externals.has(k)) throw new Error("duplicate external id");
      s.externals.set(k, copy(r));
    },
    async externalsOf(stream, seq) {
      return copy(
        [...s.externals.values()].filter(
          (r) => r.stream === stream && r.seq === seq,
        ),
      );
    },
    async pendingBefore(stream, bridge, chat, seq) {
      return s.deliveries.some(
        (d) =>
          d.state === "pending" &&
          d.stream === stream &&
          d.bridge === bridge &&
          d.chat === chat &&
          d.seq < seq,
      );
    },
    async addDelivery(d) {
      if (s.deliveries.some((x) => dKey(x) === dKey(d)))
        throw new Error("duplicate delivery");
      s.deliveries.push(copy(d));
    },
    async saveDelivery(d) {
      const i = s.deliveries.findIndex((x) => dKey(x) === dKey(d));
      if (i < 0) throw new Error("no such delivery");
      s.deliveries[i] = copy(d);
    },
    async due(now, limit, bridges) {
      return copy(
        s.deliveries
          .filter(
            (d) =>
              d.state === "pending" &&
              d.nextAt <= now &&
              (!bridges || bridges.includes(d.bridge)),
          )
          .sort((a, b) =>
            a.nextAt === b.nextAt
              ? a.seq - b.seq
              : a.nextAt < b.nextAt
                ? -1
                : 1,
          )
          .slice(0, limit),
      );
    },
    async deliveries(stream, seq) {
      return copy(
        s.deliveries.filter((d) => d.stream === stream && d.seq === seq),
      );
    },
    async lastBy(stream, author) {
      return (
        (s.entries.get(stream) ?? [])
          .filter((e) => e.kind === "message" && e.author.id === author)
          .at(-1)?.seq ?? 0
      );
    },
    async cursor(reader, stream) {
      const v = s.cursors.get(JSON.stringify([reader, stream]));
      return v ? copy(v) : null;
    },
    async saveCursor(c) {
      s.cursors.set(JSON.stringify([c.reader, c.stream]), copy(c));
    },
    async position(name) {
      return s.positions.get(name) ?? null;
    },
    async savePosition(name, rev) {
      s.positions.set(name, Math.max(rev, s.positions.get(name) ?? rev));
    },
    async removePosition(name) {
      s.positions.delete(name);
    },
  });

  return {
    transaction<T>(fn: (t: InboxTx) => Promise<T>): Promise<T> {
      const run = chain.then(async () => {
        const draft = copy(state);
        const out = await fn(tx(draft));
        state = draft;
        return out;
      });
      chain = run.catch(() => undefined);
      return run;
    },
  };
}
