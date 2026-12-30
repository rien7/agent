/**
 * The inbox as one run of an agent has it (`AgentOptions.runs`). To the inbox
 * the agent is one reader with one position in each stream; a view is what
 * keeps its runs apart, so that no tool, source or plugin has to.
 *
 * - A run is woken by, told of and lists the streams that are for it.
 * - One other than the main run has no others: to read they are not there,
 *   and to write they are refused. The main one reads and writes them all;
 *   that moves nothing there, as the position is the other run's. To read
 *   gives it the newest entries, whatever is unread there.
 * - What a run other than the main one writes says so (`data.run`). From that
 *   each knows its own posts from what the agent said in another run.
 *
 * Not exported by the package.
 */

import type { Block, ContextSource } from "@rien7/agent-context/core";
import {
  type Entry,
  entryLine,
  type Inbox,
  InboxError,
  type InboxEvent,
  type InboxText,
  type Stream,
  type ViewEntry,
} from "@rien7/agent-inbox";
import { kitDefaults } from "./defaults.ts";
import { keySegment, segmentName } from "./keys.ts";
import type { KeyValue } from "./types.ts";

/** The run a stream is for; null: the main one; undefined: none. */
export type RunOf = (stream: Stream) => string | null | undefined;

/** The run that wrote an entry of the agent's; null: the main one. */
export const writerRun = (e: {
  data?: Record<string, unknown>;
}): string | null => (typeof e.data?.run === "string" ? e.data.run : null);

/** A run's own stream: the agent and system members, never an outside chat. */
export const ownStreamOf = (agent: string, run: string) =>
  `run:${keySegment(agent)}/${keySegment(run)}`;

/** The run whose own stream it is; null: it is none. */
export function runOfOwn(agent: string, stream: Stream): string | null {
  const at = `run:${keySegment(agent)}/`;
  return stream.kind === "run" && stream.id.startsWith(at)
    ? segmentName(stream.id.slice(at.length))
    : null;
}

export function runView(
  inbox: Inbox,
  o: {
    agent: string;
    run: string | null;
    of: RunOf;
    /** The turn it has now. */
    turn(): string | undefined;
  },
): Inbox {
  const { agent, run, of } = o;
  const main = run === null;
  const mine = (st: Stream) => of(st) === run;
  /** How far the main run read in others' streams, in its running turn: nothing else keeps it. */
  let peeked: { turn: string | undefined; at: Map<string, number> } = {
    turn: undefined,
    at: new Map(),
  };
  const lookedTo = (stream: string, seq: number) => {
    const turn = o.turn();
    if (peeked.turn !== turn) peeked = { turn, at: new Map() };
    peeked.at.set(stream, Math.max(seq, peeked.at.get(stream) ?? 0));
  };
  const lookedAt = (stream: string) =>
    peeked.turn === o.turn() ? peeked.at.get(stream) : undefined;

  const notFound = (id: string) =>
    new InboxError("not_found", `no stream ${id}`);
  /** For reading: `theirs`, another run's. */
  async function toRead(id: string): Promise<"mine" | "theirs"> {
    const st = await inbox.stream(id);
    if (!st) throw notFound(id);
    if (mine(st)) return "mine";
    if (!main) throw notFound(id);
    return "theirs";
  }
  /** Whether it may have what is in a stream. */
  const has = async (id: string) => {
    if (main) return true;
    const st = await inbox.stream(id);
    return st !== null && mine(st);
  };
  /** Moves a position of the agent's: only in a stream of its own. */
  const own =
    <A extends unknown[]>(
      f: (reader: string, stream: string, ...rest: A) => Promise<void>,
    ) =>
    async (reader: string, stream: string, ...rest: A) => {
      if (reader === agent && (await toRead(stream)) === "theirs") return;
      await f(reader, stream, ...rest);
    };
  const filtered = async <T extends { stream: string }>(all: readonly T[]) => {
    const out: T[] = [];
    for (const x of all) if (await has(x.stream)) out.push(x);
    return out;
  };

  return {
    ...inbox,
    async saveStream(stream) {
      if (!main && !mine(stream))
        throw new InboxError("denied", refusal(stream.id));
      await inbox.saveStream(stream);
    },
    async stream(id) {
      const st = await inbox.stream(id);
      return st && (main || mine(st)) ? st : null;
    },
    streams: async (member) =>
      (await inbox.streams(member)).filter((st) => main || mine(st)),
    async find(at) {
      const e = await inbox.find(at);
      return e && (await has(e.stream)) ? e : null;
    },
    refs: async (stream, seq) =>
      (await has(stream)) ? inbox.refs(stream, seq) : [],
    async bound(binding) {
      const id = await inbox.bound(binding);
      return id !== null && (await has(id)) ? id : null;
    },
    async get(id) {
      const e = await inbox.get(id);
      return e && (await has(e.stream)) ? e : null;
    },
    about: async (stream, seq) =>
      (await has(stream)) ? inbox.about(stream, seq) : null,
    marked: async (rule, where) =>
      (await inbox.marked(rule, where)).filter((m) => main || mine(m.stream)),
    history: async (stream, options) =>
      (await has(stream)) ? inbox.history(stream, options) : [],
    async list(reader) {
      const all = await inbox.list(reader);
      if (reader !== agent) return filtered(all);
      const out: typeof all = [];
      for (const it of all) {
        const st = await inbox.stream(it.stream);
        if (st && mine(st)) out.push(it);
      }
      return out;
    },
    async read(reader, stream, options) {
      if (reader !== agent || (await toRead(stream)) === "mine")
        return inbox.read(reader, stream, options);
      // What is unread there is so for the other run, and reading on moves
      // nothing: it is given the newest, and goes back with `before`.
      const { peek: _, ...size } = options ?? {};
      const back = await inbox.earlier(reader, stream, {
        ...size,
        before: ((await inbox.stream(stream))?.seq ?? 0) + 1,
      });
      const through = back.entries.at(-1)?.seq ?? 0;
      lookedTo(stream, through);
      return { stream, entries: back.entries, through, remaining: 0 };
    },
    async earlier(reader, stream, options) {
      const theirs = (await toRead(stream)) === "theirs";
      const page = await inbox.earlier(reader, stream, options);
      const last = page.entries.at(-1);
      if (theirs && last) lookedTo(stream, last.seq);
      return page;
    },
    async cursor(reader, stream) {
      await toRead(stream);
      return inbox.cursor(reader, stream);
    },
    seen: own(inbox.seen),
    unseen: own(inbox.unseen),
    tell: own(inbox.tell),
    async done(reader, stream, options) {
      if (reader === agent && (await toRead(stream)) === "theirs")
        throw new InboxError(
          "denied",
          `${stream} is of another conversation of yours, which marks it done itself`,
        );
      await inbox.done(reader, stream, options);
    },
    async append(id, input, options) {
      const st = await inbox.stream(id);
      const theirs = st !== null && !mine(st);
      if (theirs && !main) throw new InboxError("denied", refusal(id));
      const given =
        input.author === agent && !main
          ? {
              ...input,
              body: { ...input.body, data: { ...input.body.data, run } },
            }
          : input;
      if (!theirs || input.author !== agent)
        return inbox.append(id, given, options);
      // The position there is the other run's: it is neither gone by, where this one read, nor moved.
      const basis = options?.basis ?? lookedAt(id);
      const r = await inbox.append(id, given, {
        ...options,
        ...(options?.basis === null
          ? { basis: null }
          : basis === undefined
            ? {}
            : { basis }),
        keep: true,
      });
      const last = r.status === "held" ? r.entries.at(-1) : undefined;
      if (last) lookedTo(id, last.seq);
      return r;
    },
    changes: async (options) => {
      const page = await inbox.changes(options);
      return main ? page : { ...page, entries: await filtered(page.entries) };
    },
    kept: async (options) => {
      const all = await inbox.kept(options);
      if (main) return all;
      const out: typeof all = [];
      for (const k of all) if (await has(k.entry.stream)) out.push(k);
      return out;
    },
    wipe: async (stream, seq) =>
      (await has(stream)) ? inbox.wipe(stream, seq) : false,
    async removeStream(id) {
      if (await has(id)) await inbox.removeStream(id);
    },
    consume: (name, handler, options) =>
      inbox.consume(
        name,
        async (e) => {
          if (await has(e.stream)) await handler(e);
        },
        options,
      ),
    on(listener) {
      /** Those it was told of, for events that name a stream and do not have it. */
      const known = new Map<string, Stream>();
      const passes = (e: InboxEvent): boolean => {
        if (e.kind === "appended") {
          known.delete(e.stream.id);
          known.set(e.stream.id, e.stream);
          if (known.size > KNOWN)
            known.delete(known.keys().next().value as string);
          // Its own posts, wherever; of others' entries, those for it.
          return e.entry.author.id === agent
            ? writerRun(e.entry.body) === run
            : mine(e.stream);
        }
        const id =
          e.kind === "synced" || e.kind === "sync_failed"
            ? e.delivery.stream
            : e.stream;
        const st = id === null ? undefined : known.get(id);
        // One of a stream it does not know moves nothing: whoever hears it looks for itself.
        return st ? mine(st) : main;
      };
      return inbox.on((e) => {
        if (passes(e)) listener(e);
      });
    },
  };
}

const KNOWN = 500;

const refusal = (stream: string) =>
  `${stream} is not a stream of this conversation`;

/** Most characters told of one entry. */
const CHARS = 2_000;

/**
 * What the agent wrote in a run's streams from another run. This one's session
 * does not have it, and to the inbox it is the agent's own, so never unread:
 * it is told with the next turn there, or in the running one.
 */
export function saidElsewhere(o: {
  /** Whole. */
  inbox: Inbox;
  agent: string;
  run: string;
  of: RunOf;
  /** How far it was told, by stream. */
  kv: KeyValue;
  focus(): readonly string[];
  /** The stream whose new messages are the turn's own text, which leaves out the agent's own. */
  chat?: string | undefined;
  text: InboxText;
}) {
  const { inbox, agent, run, kv } = o;
  const keyOf = (stream: string) => keySegment(stream);
  /** How far what is shown for the turn being sent goes, taken as told once it is. */
  let shown = new Map<string, { seq: number; had?: string }>();
  /** By stream: the session that has had, since this run opened, the last of what was read there. The inbox gives that once. */
  const had = new Map<string, string>();
  const toldOf = async (stream: string) => {
    const v = await kv.get(keyOf(stream));
    return typeof v === "number" ? v : 0;
  };
  const tell = (stream: string, seq: number) =>
    kv.update(keyOf(stream), (v) =>
      typeof v === "number" ? Math.max(v, seq) : seq,
    );

  /** What it was not told of after `from`, up to `to`. */
  async function untold(stream: string, from: number, to: number) {
    if (from >= to) return [];
    const recent = await inbox.history(stream, {
      before: to + 1,
      limit: 100,
    });
    const said = recent.filter(
      (e: ViewEntry) =>
        e.seq > from &&
        e.kind === "message" &&
        e.author.id === agent &&
        !e.retracted &&
        writerRun(e) !== run,
    );
    return said.slice(-kitDefaults.runs.elsewhere).map(line);
  }
  const line = (e: ViewEntry) =>
    entryLine(
      e.text.length > CHARS
        ? { ...e, text: e.text.slice(0, CHARS), cut: true }
        : e,
    );

  const source: ContextSource = {
    id: "elsewhere",
    async blocks({ session }) {
      const out: Block[] = [];
      shown = new Map();
      for (const [i, stream] of o.focus().entries()) {
        const st = await inbox.stream(stream);
        if (!st || o.of(st) !== run) continue;
        const { seen } = await inbox.cursor(agent, stream);
        const told = await toldOf(stream);
        const { entries: read } = await inbox.earlier(agent, stream, {
          limit: 1,
        });
        // Until it had the last of what was read there, it gets that from the inbox in this turn.
        const from =
          session !== undefined && had.get(stream) === session
            ? told
            : Math.max(told, seen);
        // And every turn what is unread, with what the agent wrote amid it.
        const to = stream === o.chat ? st.seq : seen;
        shown.set(stream, {
          seq: st.seq,
          ...(session !== undefined && read.length > 0 ? { had: session } : {}),
        });
        const lines = await untold(stream, from, to);
        if (lines.length > 0)
          out.push({
            id: `elsewhere.${i}`,
            source: "elsewhere",
            delivery: "turn",
            text: o.text.elsewhere(stream, lines),
            standing: "record",
            priority: 11,
            attrs: { stream },
          });
      }
      return out;
    },
  };
  return {
    source,
    /** The turn has it. */
    async commit() {
      const now = shown;
      for (const [stream, { seq, had: by }] of now) {
        if (by !== undefined) had.set(stream, by);
        await tell(stream, seq);
      }
      if (shown === now) shown = new Map();
    },
    /** Whether this is news for the run. */
    hears: (entry: Entry, stream: Stream) =>
      entry.kind === "message" &&
      entry.author.id === agent &&
      writerRun(entry.body) !== run &&
      o.of(stream) === run,
    /** Tell a running turn; not taken, the next turn has it. */
    async notice(stream: string, steer: (text: string) => Promise<boolean>) {
      const st = await inbox.stream(stream);
      if (!st || o.of(st) !== run) return;
      // The turn may be going on before what it was sent with is taken as told.
      const told = shown.get(stream)?.seq ?? (await toldOf(stream));
      const lines = await untold(stream, told, st.seq);
      if (lines.length > 0 && (await steer(o.text.elsewhere(stream, lines))))
        await tell(stream, st.seq);
    },
  };
}
