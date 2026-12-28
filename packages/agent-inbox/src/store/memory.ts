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
import type { InboxStore, InboxTx } from "./types.ts";

interface State {
  streams: Map<string, StreamState>;
  entries: Map<string, Entry[]>;
  ids: Map<string, [string, number]>;
  externals: Map<string, ExternalRef>;
  deliveries: Delivery[];
  cursors: Map<string, Cursor>;
  rev: number;
  /** Every entry, in rev order: [stream, seq]. */
  log: [string, number][];
  positions: Map<string, number>;
}

const empty = (): State => ({
  streams: new Map(),
  entries: new Map(),
  ids: new Map(),
  externals: new Map(),
  deliveries: [],
  cursors: new Map(),
  rev: 0,
  log: [],
  positions: new Map(),
});

const copy = <T>(v: T): T => structuredClone(v);
const bindingKey = (bridge: string, chat: string, thread: string | null) =>
  JSON.stringify([bridge, chat, thread]);
const dKey = (d: Pick<Delivery, "stream" | "seq" | "bridge" | "chat">) =>
  JSON.stringify([d.stream, d.seq, d.bridge, d.chat]);

export function createMemoryStore(): InboxStore {
  let state = empty();
  let chain: Promise<unknown> = Promise.resolve();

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
        const e = s.entries.get(stream)?.[seq - 1];
        if (!e || e.rev <= after) continue;
        out.push(copy(e));
        if (out.length >= limit) break;
      }
      return out;
    },
    async head() {
      return s.rev;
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
      const e = s.entries.get(stream)?.[seq - 1];
      return e ? copy(e) : null;
    },
    async byId(id) {
      const at = s.ids.get(id);
      if (!at) return null;
      const e = s.entries.get(at[0])?.[at[1] - 1];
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
