/**
 * In-memory store, for tests and single-process hosts. Transactions run one
 * at a time; a transaction that throws leaves nothing behind.
 *
 * A transaction writes in place and keeps how to take each write back, so
 * its cost is that of what it touches, not of everything the store holds.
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
  type Purged,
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
  marks: Map<string, { name: string; stream: string; seq: number }>;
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
  marks: new Map(),
});

const copy = <T>(v: T): T => structuredClone(v);
const bindingKey = (bridge: string, chat: string, thread: string | null) =>
  JSON.stringify([bridge, chat, thread]);
const dKey = (d: Pick<Delivery, "stream" | "seq" | "bridge" | "chat">) =>
  JSON.stringify([d.stream, d.seq, d.bridge, d.chat]);

export function createMemoryStore({ firstRev }: StoreOptions = {}): InboxStore {
  const s = empty(revBefore(firstRev));
  let chain: Promise<unknown> = Promise.resolve();

  const at = (stream: string, seq: number): Entry | undefined => {
    const list = s.entries.get(stream) ?? [];
    const e = list[seq - 1];
    return e?.seq === seq ? e : list.find((x) => x.seq === seq);
  };

  /** The store in one transaction; `undone` is told how to take back each write, before it is made. */
  const tx = (undone: (back: () => void) => void): InboxTx => {
    const put = <K, V>(map: Map<K, V>, key: K, value: V) => {
      const had = map.has(key);
      const old = map.get(key) as V;
      undone(() => {
        if (had) map.set(key, old);
        else map.delete(key);
      });
      map.set(key, value);
    };
    const push = <T>(list: T[], value: T) => {
      undone(() => list.pop());
      list.push(value);
    };
    /** Also for taking out of a map: put back one by one, its keys would stand in another order. */
    const replace = <K extends keyof State>(part: K, value: State[K]) => {
      const old = s[part];
      undone(() => {
        s[part] = old;
      });
      s[part] = value;
    };
    const without = <K, V>(map: Map<K, V>, gone: (v: V, k: K) => boolean) =>
      new Map([...map].filter(([k, v]) => !gone(v, k)));
    /** Take these entries out, with their outside ids and deliveries. */
    const drop = (stream: string, gone: (seq: number) => boolean) => {
      const goes = (x: { stream: string; seq: number }) =>
        x.stream === stream && gone(x.seq);
      const list = s.entries.get(stream) ?? [];
      put(
        s.entries,
        stream,
        list.filter((e) => !goes(e)),
      );
      replace(
        "ids",
        without(s.ids, ([st, seq]) => goes({ stream: st, seq })),
      );
      replace(
        "log",
        s.log.filter(([st, seq]) => !goes({ stream: st, seq })),
      );
      replace(
        "deliveries",
        s.deliveries.filter((d) => !goes(d)),
      );
      replace("externals", without(s.externals, goes));
    };

    return {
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
        put(s.streams, stream.id, {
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
        drop(id, () => true);
        replace(
          "entries",
          without(s.entries, (_, k) => k === id),
        );
        replace(
          "streams",
          without(s.streams, (_, k) => k === id),
        );
        replace(
          "cursors",
          without(s.cursors, (c) => c.stream === id),
        );
        replace(
          "marks",
          without(s.marks, (m) => m.stream === id),
        );
      },
      async insert(entry) {
        const st = s.streams.get(entry.stream);
        if (!st) throw new Error(`no stream ${entry.stream}`);
        if (entry.seq !== st.seq + 1) throw new Error("seq out of order");
        if (s.ids.has(entry.id))
          throw new Error(`duplicate entry id ${entry.id}`);
        const list = s.entries.get(entry.stream);
        if (list) push(list, copy(entry));
        else put(s.entries, entry.stream, [copy(entry)]);
        put(s.ids, entry.id, [entry.stream, entry.seq]);
        push(s.log, [entry.stream, entry.seq]);
        put(s.streams, st.id, { ...st, seq: entry.seq, lastAt: entry.at });
      },
      async nextRev() {
        replace("rev", s.rev + 1);
        return s.rev;
      },
      async changes(after, limit) {
        const out: Entry[] = [];
        for (const [stream, seq] of s.log) {
          const e = at(stream, seq);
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
          const e = at(stream, seq);
          if (!e || e.wiped || e.rev <= after) continue;
          out.push(copy(e));
          if (out.length >= limit) break;
        }
        return out;
      },
      async wipe(stream, seq, wiped) {
        const e = at(stream, seq);
        if (!e) return;
        const { body, wiped: before } = e;
        undone(() => {
          e.body = body;
          if (before) e.wiped = before;
          else delete e.wiped;
        });
        e.body = { text: "" };
        e.wiped = copy(wiped);
      },
      async purge(wipedBefore) {
        const out: Purged[] = [];
        for (const [stream, list] of s.entries) {
          const changed = new Set(
            list.map((e) => (e.wiped ? undefined : e.target)),
          );
          const gone = new Set(
            list
              .filter(
                (e) =>
                  e.wiped && e.wiped.at < wipedBefore && !changed.has(e.seq),
              )
              .map((e) => e.seq),
          );
          if (gone.size > 0) drop(stream, (seq) => gone.has(seq));
          for (const { seq, replyTo, target } of list)
            if (gone.has(seq))
              out.push({
                stream,
                seq,
                ...(replyTo === undefined ? {} : { replyTo }),
                ...(target === undefined ? {} : { target }),
              });
        }
        return out;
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
        const e = at(stream, seq);
        return e ? copy(e) : null;
      },
      async byId(id) {
        const where = s.ids.get(id);
        const e = where && at(...where);
        return e ? copy(e) : null;
      },
      async byKey(stream, key) {
        const e = (s.entries.get(stream) ?? []).find((x) => x.key === key);
        return e ? copy(e) : null;
      },
      async about(stream, seq) {
        return copy(
          (s.entries.get(stream) ?? []).filter(
            (e) => e.replyTo === seq || e.target === seq,
          ),
        );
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
        put(s.externals, k, copy(r));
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
        push(s.deliveries, copy(d));
      },
      async saveDelivery(d) {
        const i = s.deliveries.findIndex((x) => dKey(x) === dKey(d));
        if (i < 0) throw new Error("no such delivery");
        const list = s.deliveries;
        const old = list[i] as Delivery;
        undone(() => {
          list[i] = old;
        });
        list[i] = copy(d);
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
        put(s.cursors, JSON.stringify([c.reader, c.stream]), copy(c));
      },
      async position(name) {
        return s.positions.get(name) ?? null;
      },
      async savePosition(name, rev) {
        put(s.positions, name, Math.max(rev, s.positions.get(name) ?? rev));
      },
      async removePosition(name) {
        replace(
          "positions",
          without(s.positions, (_, k) => k === name),
        );
      },
      async positions(prefix) {
        return [...s.positions.keys()]
          .filter((name) => name.startsWith(prefix))
          .sort();
      },
      async mark(name, stream, seq, on) {
        const key = JSON.stringify([name, stream, seq]);
        if (s.marks.has(key) === on) return;
        if (on) put(s.marks, key, { name, stream, seq });
        else
          replace(
            "marks",
            without(s.marks, (_, k) => k === key),
          );
      },
      async marked(name) {
        return [...s.marks.values()]
          .filter((m) => m.name === name)
          .map(({ stream, seq }) => ({ stream, seq }))
          .sort((a, b) =>
            a.stream === b.stream
              ? a.seq - b.seq
              : a.stream < b.stream
                ? -1
                : 1,
          );
      },
    };
  };

  return {
    transaction<T>(fn: (t: InboxTx) => Promise<T>): Promise<T> {
      const run = chain.then(async () => {
        const undo: (() => void)[] = [];
        let over = false;
        try {
          return await fn(
            tx((back) => {
              // A late write would land outside of any transaction.
              if (over) throw new Error("the transaction is over");
              undo.push(back);
            }),
          );
        } catch (e) {
          for (const back of undo.reverse()) back();
          throw e;
        } finally {
          over = true;
        }
      });
      chain = run.catch(() => undefined);
      return run;
    },
  };
}
