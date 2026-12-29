/**
 * What an agent on the serving side is doing, for the peers of the streams
 * it is about: read from the agent's own snapshot (`ActivitySource`, the
 * kit's `Agent` is one) whenever it says that something changed.
 *
 * - Facts only, and only those that concern one stream: a turn about
 *   something else, or work whose result goes elsewhere, is not there.
 * - Of a tool call its name and the tool's own title, never what it was
 *   given or gave; of a turn, not its text.
 * - Kept here is only what the snapshot does not say of the running turn:
 *   that it stalled, and which entries were steered into it.
 */

import type { ReadSpan } from "@rien7/agent-inbox";
import type { WireDoing, WireMessageState } from "./wire.ts";

/**
 * What peers may be told of. `turn`: its state; `calls`: tool calls in
 * flight, and the tool that began a piece of work; `approvals`: that it
 * waits on a person; `held`: which rule keeps what is unread waiting;
 * `work`: what goes on beside turns; `messages`: what became of the peer's
 * own messages.
 */
export type ActivityPart =
  | "turn"
  | "calls"
  | "approvals"
  | "held"
  | "work"
  | "messages";

/** All of it, nothing, or these parts. */
export type ActivityShare = boolean | readonly ActivityPart[];

const PARTS: readonly ActivityPart[] = [
  "turn",
  "calls",
  "approvals",
  "held",
  "work",
  "messages",
];

export const partsOf = (share: ActivityShare): ReadonlySet<ActivityPart> =>
  new Set(share === true ? PARTS : share === false ? [] : share);

/** An agent's snapshot, as far as it is read here. Times are epoch milliseconds. */
export interface SourceActivity {
  /** The agent's member id in its streams. */
  agent: string;
  turn: {
    id: string;
    focus: readonly string[];
    state: "starting" | "active" | "stopping" | "ending";
    startedAt: number;
    read?: readonly ReadSpan[];
  } | null;
  held: readonly { stream: string; by: string; until?: number }[];
  approvals: readonly {
    requestId: string;
    type: string;
    since: number;
    /** The turn it was asked in; one asked between turns is about no stream. */
    turn?: string;
  }[];
  calls?: readonly {
    id: string;
    parent?: string;
    tool: string;
    title?: string;
    origin: "kit" | "runtime";
    /** The stream of the scope it was made in: told only there. Absent: not known, and told wherever the turn is. */
    stream?: string;
    startedAt: number;
    askedAt?: number;
  }[];
  work?: readonly {
    id: string;
    plugin: string;
    title?: string;
    status?: string;
    tool?: string;
    stream?: string;
    /** The stream it was started from: it is that one's too. */
    origin?: string;
    agent?: string;
    startedAt: number;
    cancellable?: true;
    stopping?: true;
  }[];
  /** The agents it spawned: each speaks for itself. */
  workers?: readonly SourceActivity[];
}

/** Whose activity peers are told: the kit's `Agent`, or a host's own over a run. A listener that hears of a change finds it in the snapshot already. */
export interface ActivitySource {
  activity(): SourceActivity;
  on(listener: (event: { kind: string }) => void): () => void;
}

/** What the running turn's snapshot does not say of it. */
interface Noted {
  source: ActivitySource;
  turn: string;
  quietMs?: number;
  steered: ReadSpan[];
}

/** Said often, or about nothing that is told here. */
const IGNORED = new Set(["usage", "error", "background", "task", "bridge"]);

const inSpan = (spans: readonly ReadSpan[], stream: string, seq: number) =>
  spans.some((s) => s.stream === stream && s.from <= seq && seq <= s.to);

/** The agents followed, and what is told of each. `changed` is called on each change. */
export function follower(changed: () => void) {
  /** Each with how to stop listening to it. */
  const sources = new Map<ActivitySource, () => void>();
  const noted = new Map<string, Noted>();

  const note = (source: ActivitySource, agent: string, turn: string) => {
    const had = noted.get(agent);
    if (had?.turn === turn) return had;
    const made: Noted = { source, turn, steered: [] };
    noted.set(agent, made);
    return made;
  };

  function hear(
    source: ActivitySource,
    agent: string,
    event: { kind: string },
  ): boolean {
    const e = event as {
      kind: string;
      agent?: string;
      event?: { kind: string };
      turn?: { id: string };
      quietMs?: number;
      read?: readonly ReadSpan[];
    };
    if (e.kind === "worker" && e.agent !== undefined && e.event)
      return hear(source, e.agent, e.event);
    if (e.kind === "turn_ended" || e.kind === "closed") noted.delete(agent);
    else if (e.kind === "stalled" && e.turn && e.quietMs !== undefined)
      note(source, agent, e.turn.id).quietMs = e.quietMs;
    else if (e.kind === "notice" && e.turn && e.read)
      note(source, agent, e.turn.id).steered.push(...e.read);
    return !IGNORED.has(e.kind);
  }

  const ofTurn = (a: SourceActivity) => {
    const n = noted.get(a.agent);
    return n && n.turn === a.turn?.id ? n : undefined;
  };

  function unfollow(source: ActivitySource) {
    const off = sources.get(source);
    if (!off) return;
    sources.delete(source);
    off();
    // Its workers' with its own.
    for (const [agent, n] of noted)
      if (n.source === source) noted.delete(agent);
    changed();
  }

  return {
    follow(source: ActivitySource): () => void {
      if (sources.has(source)) throw new Error("it is followed already");
      const { agent } = source.activity();
      const off = source.on((e) => {
        if (hear(source, agent, e)) changed();
      });
      sources.set(source, off);
      changed();
      return () => unfollow(source);
    },

    /** Follow none any more. */
    close() {
      for (const s of [...sources.keys()]) unfollow(s);
    },

    /** Every agent followed, and those they spawned, as they are now. */
    now(): SourceActivity[] {
      const out = new Map<string, SourceActivity>();
      const add = (a: SourceActivity) => {
        if (!out.has(a.agent)) out.set(a.agent, a);
        for (const w of a.workers ?? []) add(w);
      };
      for (const s of sources.keys()) add(s.activity());
      return [...out.values()];
    },

    /** How the running turn got an entry it was given; undefined: it was not given it. */
    given(
      a: SourceActivity,
      stream: string,
      seq: number,
    ): Extract<WireMessageState, "shown" | "steered"> | undefined {
      if (!inSpan(a.turn?.read ?? [], stream, seq)) return undefined;
      return inSpan(ofTurn(a)?.steered ?? [], stream, seq)
        ? "steered"
        : "shown";
    },

    /** What `a` is doing about one stream, less the peer's messages. */
    doing(
      a: SourceActivity,
      stream: string,
      parts: ReadonlySet<ActivityPart>,
    ): WireDoing {
      const out: WireDoing = {};
      const turn = a.turn?.focus.includes(stream) ? a.turn : null;
      if (turn && parts.has("turn")) {
        const quietMs = ofTurn(a)?.quietMs;
        out.turn = {
          state: turn.state,
          ...time("since", turn.startedAt),
          ...(quietMs === undefined ? {} : { stalled: { quietMs } }),
        };
      }
      if (turn && parts.has("calls")) {
        const all = a.calls ?? [];
        // The runtime's own record of a call to a kit tool is that call.
        const served = new Set(
          all.filter((c) => c.origin === "kit").map((c) => c.parent),
        );
        const calls = all
          .filter((c) => c.origin === "kit" || !served.has(c.id))
          .filter((c) => c.stream === undefined || c.stream === stream)
          .map((c) => ({
            tool: c.tool,
            ...(c.title === undefined ? {} : { title: c.title }),
            ...time("since", c.startedAt),
            ...time("asked", c.askedAt),
          }));
        if (calls.length > 0) out.calls = calls;
      }
      if (turn && parts.has("approvals")) {
        const approvals = a.approvals
          .filter((r) => r.turn === turn.id)
          .map((r) => ({
            id: r.requestId,
            kind: r.type,
            ...time("since", r.since),
          }));
        if (approvals.length > 0) out.approvals = approvals;
      }
      const held = a.held.find((h) => h.stream === stream);
      if (held && parts.has("held"))
        out.held = { by: held.by, ...time("until", held.until) };
      if (parts.has("work")) {
        const work = (a.work ?? [])
          .filter((w) => w.stream === stream || w.origin === stream)
          .map((w) => {
            // A tool's job has the tool's title.
            const hidden = w.tool !== undefined && !parts.has("calls");
            return {
              id: w.id,
              plugin: w.plugin,
              ...(w.title === undefined || hidden ? {} : { title: w.title }),
              ...(w.status === undefined ? {} : { status: w.status }),
              ...(w.tool === undefined || hidden ? {} : { tool: w.tool }),
              ...(w.agent === undefined ? {} : { agent: w.agent }),
              ...time("since", w.startedAt),
              ...(w.cancellable ? { cancellable: true as const } : {}),
              ...(w.stopping ? { stopping: true as const } : {}),
            };
          });
        if (work.length > 0) out.work = work;
      }
      return out;
    },
  };
}

/** The streams an agent's snapshot says something of. */
export const streamsOf = (a: SourceActivity): string[] => [
  ...(a.turn?.focus ?? []),
  ...(a.turn?.read ?? []).map((r) => r.stream),
  ...a.held.map((h) => h.stream),
  ...(a.work ?? []).flatMap((w) =>
    [w.stream, w.origin].filter((s) => s !== undefined),
  ),
];

/** A time as the wire has it; nothing for one that is none (a rule that never lets go). */
function time<K extends string>(
  key: K,
  ms: number | undefined,
): { [P in K]?: string } {
  const d = new Date(ms ?? Number.NaN);
  return (Number.isNaN(d.getTime()) ? {} : { [key]: d.toISOString() }) as {
    [P in K]?: string;
  };
}
