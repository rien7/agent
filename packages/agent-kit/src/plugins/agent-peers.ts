/**
 * `agentPeers()`: what keeps the agent's conversations with other agents
 * from going on by themselves. Replying to an agent is optional on both
 * sides, and that is only text; this holds when the text is ignored.
 *
 * An agent with `bridges` has it by default. Who lets a parked
 * conversation go on is the host's: it hears the event (`data.budget` is
 * `parked`, `data.peer` the member), asks a person, and calls `attention`
 * or lets them into the stream.
 *
 * It is about streams bound to an outside chat where another member is an
 * agent. It goes by members, so it needs no contacts: where a contact's
 * identities are one member, counting per member is counting per contact.
 *
 * - **Budget.** The agent's turns for a peer's streams are counted since a
 *   person last showed attention in one of them: wrote there, or read on
 *   (their `seen` moved). At `notice` an event says so in the stream; at
 *   `limit` the peer's streams are parked (they wake no turns, and are not
 *   told during one) until a person shows attention, and another event says
 *   that. Nothing is read into what was said.
 * - **Rate.** At most `agentPerMinute` turns a minute driven by agents,
 *   whoever they are: a ceiling on cost.
 * - **The note.** A conversation the agent opens with another agent starts
 *   with what is expected of it.
 * - **Reading is enough**, when the host says so: what a peer wrote stops
 *   waiting once a turn has read it. Off by default: it is listed until the
 *   agent posts there or marks it done.
 * - **Status.** Whether a peer is working on a reply, in the agent's
 *   context. Off by default: an agent that sees who is working starts
 *   deciding by that instead of by what was said.
 */

import type { Block, ContextScope } from "@rien7/agent-context/core";
import {
  type AppendInput,
  type EntryBody,
  InboxError,
  type InboxEvent,
  type InboxItem,
  inboxDefaults,
  type Member,
  oneLine,
  ref,
  type Stream,
} from "@rien7/agent-inbox";
import type { BridgeState } from "@rien7/agent-inbox/bridges";
import type { RunEvent, WakeClass } from "@rien7/agent-run";
import { kitDefaults } from "../defaults.ts";
import { postAs } from "../post.ts";
import type { AgentPlugin, PluginContext } from "../types.ts";

/** The levels of a budget, in turns. */
export interface PeerLevels {
  notice?: number;
  limit?: number;
}

/** A peer's budget, as it stands. */
export interface PeerUsage {
  /** Turns for their streams since a person's attention. */
  turns: number;
  notice: number;
  limit: number;
  parked: boolean;
}

export interface AgentPeersText {
  /** The event at the notice level. */
  notice(peer: Member, usage: PeerUsage): string;
  /** The event at the limit. */
  parked(peer: Member, usage: PeerUsage): string;
  /** A peer's live status in the context (`status`). */
  status(peer: Member, state: "working" | "gone"): string;
}

const called = (m: Member) => oneLine(m.name ?? m.id);

export const defaultAgentPeersText: AgentPeersText = {
  notice: (p, u) =>
    `${u.turns} turns with ${called(p)} since a person looked here; ${u.limit - u.turns} left before this conversation waits for one.`,
  parked: (p, u) =>
    `${u.turns} turns with ${called(p)} since a person looked here. The conversation is parked: new messages wake nobody until a person reads or writes here.`,
  status: (_p, state) =>
    state === "working" ? "is working on a reply" : "is gone",
};

export interface AgentPeersOptions extends PeerLevels {
  /** Other levels for some peers, by member id (a contact's name). */
  levels?: Readonly<Record<string, PeerLevels>>;
  /** Default: kitDefaults.agentPeers.agentPerMinute. The host's own `wake.agentPerMinute` goes first. */
  agentPerMinute?: number;
  /**
   * What a conversation the agent opens with another agent starts with,
   * before its first message; null: nothing. Default: inboxDefaults.agents.note.
   */
  note?: string | null;
  /**
   * A peer's messages the agent has read by the end of a turn are done
   * (reason `no_reply`), where nobody else waits. Default:
   * kitDefaults.agentPeers.readIsEnough.
   */
  readIsEnough?: boolean;
  /** Put a peer's live status in the agent's context, where they are the only one on the other side. Default: kitDefaults.agentPeers.status. */
  status?: boolean;
  text?: Partial<AgentPeersText>;
  /** Who writes the budget's events. Default: kitDefaults.agentPeers.member. */
  member?: Member;
  /** How often to look for attention other processes heard, while something is parked. Default: kitDefaults.agentPeers.checkMs. */
  checkMs?: number;
}

export interface AgentPeers extends AgentPlugin {
  /** A peer's budget, by member id; null: no such peer is known. */
  usage(member: string): PeerUsage | null;
  /**
   * A person looked, somewhere the record does not show (a list, a stream
   * they are not a member of): the count for this peer starts again.
   */
  attention(member: string): Promise<void>;
}

/** What is kept per peer. */
interface Kept {
  turns: number;
  /** How often attention started the count again (keys the events). */
  round: number;
  /** The last event written this round. */
  said?: "notice" | "parked";
  /** Per stream, up to where attention was looked for: the last seq, and each person's `seen`. */
  marks: Record<string, { seq: number; seen: Record<string, number> }>;
}

interface Talk {
  stream: Stream;
  /** People write there through a bridge too: a group, where who is meant is the inbox's to say. */
  group: boolean;
}

/** Whether a plugin is this one, however it was made. */
export const isAgentPeers = (p: AgentPlugin): p is AgentPeers =>
  p.name === "agent-peers" && "attention" in p && "usage" in p;

const levelsOk = (l: PeerLevels) =>
  [l.notice, l.limit].every((n) => n === undefined || n >= 1);

export function agentPeers(options: AgentPeersOptions = {}): AgentPeers {
  for (const l of [options, ...Object.values(options.levels ?? {})])
    if (!levelsOk(l)) throw new Error("a budget is at least 1 turn");
  const d = kitDefaults.agentPeers;
  const text = { ...defaultAgentPeersText, ...options.text };
  const note =
    options.note === undefined ? inboxDefaults.agents.note : options.note;
  const member: Member = options.member ?? { ...d.member };
  /** Everything about the agent it is installed in; null until set up. */
  let on: ReturnType<typeof install> | null = null;
  const installed = () => {
    if (!on) throw new Error("agentPeers is not set up");
    return on;
  };
  return {
    name: "agent-peers",
    usage: (m) => installed().usage(m),
    attention: (m) => installed().looked(m),
    async setup(ctx) {
      if (on) throw new Error("agentPeers is already set up for an agent");
      on = install(ctx);
      return on.parts;
    },
  };

  function install(ctx: PluginContext) {
    const { inbox } = ctx;
    const kv = ctx.kv();
    const kept = new Map<string, Kept>();
    /** Streams with peers in them. */
    const talks = new Map<string, Talk>();
    const states = new Map<string, Exclude<BridgeState, "idle">>();
    let timer: ReturnType<typeof setInterval> | null = null;
    /** One change to what is kept at a time. */
    let queue: Promise<unknown> = Promise.resolve();
    const later = (f: () => Promise<void>) => {
      const p = queue.then(f);
      queue = p.catch(() => undefined);
      return p;
    };
    const quietly = (p: Promise<unknown>) => void p.catch(() => undefined);

    const peersIn = (stream: Stream | undefined): Member[] =>
      stream?.bindings.length
        ? stream.members.filter((m) => m.kind === "agent" && m.id !== ctx.agent)
        : [];
    const personsIn = (stream: Stream) =>
      stream.members.filter((m) => m.kind === "person").map((m) => m.id);

    const keptOf = (peer: string): Kept => {
      const k = kept.get(peer) ?? { turns: 0, round: 0, marks: {} };
      kept.set(peer, k);
      return k;
    };
    const keep = (peer: string) =>
      kv.put(`state/${peer}`, structuredClone(keptOf(peer)));

    const usageOf = (peer: string): PeerUsage => {
      const own = options.levels?.[peer];
      const limit = own?.limit ?? options.limit ?? d.limit;
      const turns = kept.get(peer)?.turns ?? 0;
      return {
        turns,
        notice: own?.notice ?? options.notice ?? d.notice,
        limit,
        parked: turns >= limit,
      };
    };

    const track = (stream: Stream): Talk | null => {
      if (peersIn(stream).length === 0) {
        talks.delete(stream.id);
        return null;
      }
      const t = { stream, group: talks.get(stream.id)?.group ?? false };
      talks.set(stream.id, t);
      return t;
    };

    /** A stream met for the first time: whether it is a group is in its last entries, and its peers' counts in the store. */
    async function meet(stream: Stream) {
      const fresh = !talks.has(stream.id);
      const t = track(stream);
      if (!t || !fresh) return;
      const last = await inbox.history(stream.id, { limit: 100 });
      if (last.some((e) => e.via !== undefined && e.author.kind === "person"))
        t.group = true;
      for (const p of peersIn(stream)) {
        if (kept.has(p.id)) continue;
        const k = (await kv.get(`state/${p.id}`)) as Kept | undefined;
        if (k && !kept.has(p.id)) kept.set(p.id, k);
      }
    }

    /** A person looked: count from here. */
    function attention(peer: string) {
      const k = keptOf(peer);
      if (k.turns === 0) return;
      const was = usageOf(peer);
      k.turns = 0;
      k.round++;
      delete k.said;
      if (was.parked || was.turns >= was.notice)
        ctx.telemetry.point("attention", {
          peer,
          turns: was.turns,
          parked: was.parked,
        });
      if (was.parked) ctx.poke();
    }

    /**
     * Look in the record for attention that was not heard live: what
     * happened while down, and what other processes did.
     */
    async function look(peer: string) {
      const k = keptOf(peer);
      let found = false;
      for (const [id, t] of [...talks]) {
        if (!peersIn(t.stream).some((p) => p.id === peer)) continue;
        const st = await inbox.stream(id);
        if (!st || !track(st)) continue;
        const mark = k.marks[id];
        const seen: Record<string, number> = {};
        for (const p of personsIn(st)) {
          seen[p] = (await inbox.cursor(p, id)).seen;
          if (mark && seen[p] > (mark.seen[p] ?? 0)) found = true;
        }
        for (let after = mark?.seq ?? st.seq; after < st.seq; ) {
          const page = await inbox.history(id, { after, limit: 200 });
          if (page.length === 0) break;
          if (page.some((e) => e.author.kind === "person")) found = true;
          after = page.at(-1)?.seq ?? st.seq;
        }
        // What was heard live meanwhile is further on.
        const now = k.marks[id];
        for (const p of Object.keys(seen))
          seen[p] = Math.max(seen[p] ?? 0, now?.seen[p] ?? 0);
        k.marks[id] = { seq: Math.max(st.seq, now?.seq ?? 0), seen };
      }
      if (found) attention(peer);
      await keep(peer);
    }

    /** After a turn for them: say where the budget stands, once per level. */
    async function settle(peer: Member, streams: readonly string[]) {
      await look(peer.id);
      const k = keptOf(peer.id);
      const u = usageOf(peer.id);
      const level = u.parked
        ? "parked"
        : u.turns >= u.notice
          ? "notice"
          : undefined;
      if (!level || k.said === level) return;
      for (const stream of streams)
        try {
          await postAs(
            inbox,
            stream,
            member,
            {
              text: text[level](peer, u),
              data: {
                peer: peer.id,
                budget: level,
                turns: u.turns,
                limit: u.limit,
              },
            },
            `agent-peers:${level}:${peer.id}:${k.round}`,
            { kind: "event" },
          );
        } catch (e) {
          // Written before a restart, at another count: it is there.
          if (!(e instanceof InboxError && e.code === "conflict")) throw e;
        }
      k.said = level;
      await keep(peer.id);
      ctx.telemetry.point("budget", {
        peer: peer.id,
        level,
        turns: u.turns,
        limit: u.limit,
      });
    }

    /** What peers wrote and the agent read no longer waits, unless someone else does there too. */
    async function release() {
      for (const it of await inbox.list(ctx.agent)) {
        if (!talks.has(it.stream) || it.waiting === 0) continue;
        if (it.waitingUnread > 0 || it.waiting > it.waitingBy.agent) continue;
        await inbox.done(ctx.agent, it.stream, {
          through: it.seen,
          reason: "no_reply",
        });
      }
    }

    /** The peers a turn is for, with their streams in it. */
    function peersOf(focus: readonly string[]) {
      const out = new Map<string, { peer: Member; streams: string[] }>();
      for (const id of focus)
        for (const peer of peersIn(talks.get(id)?.stream)) {
          const p = out.get(peer.id) ?? { peer, streams: [] };
          p.streams.push(id);
          out.set(peer.id, p);
        }
      return out;
    }

    const count = (focus: readonly string[]) => {
      for (const peer of peersOf(focus).keys()) {
        keptOf(peer).turns++;
        quietly(later(() => keep(peer)));
      }
    };

    function onRun(e: RunEvent) {
      if (e.kind === "turn_started" && e.turn.attempt === 1) {
        const { focus } = e.turn;
        count(focus.filter((id) => talks.has(id)));
        // Streams no entry was heard of here (another process wrote it).
        const unmet = focus.filter((id) => !talks.has(id));
        if (unmet.length > 0)
          quietly(
            later(async () => {
              for (const id of unmet) {
                const st = await inbox.stream(id);
                if (st) await meet(st);
              }
              count(unmet);
            }),
          );
      } else if (e.kind === "turn_ended") {
        const { focus } = e.end.turn;
        quietly(
          later(async () => {
            for (const { peer, streams } of peersOf(focus).values())
              await settle(peer, streams);
          }),
        );
        if (options.readIsEnough ?? d.readIsEnough) quietly(later(release));
      }
    }

    function onInbox(e: InboxEvent) {
      if (e.kind === "status") {
        if (e.stream === null) return;
        if (e.state === "idle") states.delete(e.stream);
        else states.set(e.stream, e.state);
      } else if (e.kind === "appended") {
        const t = track(e.stream);
        if (!t) return;
        const by = e.entry.author;
        if (by.kind === "person" && e.entry.via !== undefined) t.group = true;
        for (const { id: peer } of peersIn(e.stream)) {
          const { marks } = keptOf(peer);
          const mark = marks[e.stream.id] ?? { seq: 0, seen: {} };
          marks[e.stream.id] = mark;
          if (by.kind === "person") {
            // Writing moves the writer's position when it was current.
            if ((mark.seen[by.id] ?? 0) >= e.entry.seq - 1)
              mark.seen[by.id] = e.entry.seq;
            attention(peer);
          }
          if (mark.seq === e.entry.seq - 1) mark.seq = e.entry.seq;
          if (by.kind === "person") quietly(later(() => keep(peer)));
        }
      } else if (e.kind === "seen" && e.reader !== ctx.agent) {
        const t = talks.get(e.stream);
        if (!t) return;
        const peers = peersIn(t.stream).map((p) => p.id);
        if (!personsIn(t.stream).includes(e.reader)) {
          // Someone who joined since: the stream says who they are.
          if (!t.stream.members.some((m) => m.id === e.reader))
            for (const p of peers) quietly(later(() => look(p)));
          return;
        }
        for (const p of peers) {
          const { marks } = keptOf(p);
          const mark = marks[e.stream] ?? { seq: 0, seen: {} };
          marks[e.stream] = mark;
          mark.seen[e.reader] = Math.max(mark.seen[e.reader] ?? 0, e.seen);
          attention(p);
          quietly(later(() => keep(p)));
        }
      }
    }

    function classify(item: InboxItem): WakeClass | undefined {
      const t = talks.get(item.stream);
      if (!t) return undefined;
      const parked = peersIn(t.stream).some((p) => usageOf(p.id).parked);
      // People first: what they write is never held.
      if (t.group)
        return parked && item.waitingUnread === item.waitingUnreadBy.agent
          ? "parked"
          : undefined;
      if (item.messagesBy.person > 0) return "person";
      if (parked) return "parked";
      // With a person looking on, nobody is mentioned and the stream is no pair: it is still for the agent.
      return item.messagesBy.agent > 0 ? "agent" : undefined;
    }

    /** The note before the first message the agent opens a conversation with. */
    async function posting(
      stream: Stream,
      input: AppendInput,
    ): Promise<{ body: EntryBody } | undefined> {
      if (
        !note ||
        peersIn(stream).length === 0 ||
        (input.kind ?? inboxDefaults.append.kind) !== "message"
      )
        return undefined;
      const opened = {
        ...input.body,
        text: `${note}\n\n${input.body.text}`.trimEnd(),
      };
      const before = (await inbox.history(stream.id, { limit: 50 })).filter(
        (e) => e.kind === "message",
      );
      if (before.length === 0) return { body: opened };
      // The same post again (its key) is the same entry, note included.
      const first = before[0];
      return input.key !== undefined &&
        first?.author.id === ctx.agent &&
        first.text === opened.text
        ? { body: opened }
        : undefined;
    }

    /** Live status in the context: only where one peer is all of the other side. */
    const source = {
      id: "agent-peers",
      async blocks(scope: ContextScope): Promise<Block[]> {
        if (scope.opening) return [];
        const lines: string[] = [];
        for (const [id, state] of states) {
          const t = talks.get(id);
          const [peer, ...more] = peersIn(t?.stream);
          if (!peer || more.length > 0 || t?.group) continue;
          lines.push(
            `${called(peer)} (${ref.stream(id)}) ${text.status(peer, state)}`,
          );
        }
        return lines.length
          ? [
              {
                id: "agent-peers.status",
                source: "agent-peers",
                delivery: "turn",
                standing: "live",
                text: lines.join("\n"),
                summary: `${lines.length} agent(s) working or gone`,
              },
            ]
          : [];
      },
    };

    const known = () => [
      ...new Set(
        [...talks.values()].flatMap((t) => peersIn(t.stream).map((p) => p.id)),
      ),
    ];

    return {
      usage: (peer: string) =>
        kept.has(peer) || known().includes(peer) ? usageOf(peer) : null,
      looked: (peer: string) =>
        later(async () => {
          attention(peer);
          await keep(peer);
        }),
      parts: {
        ...((options.status ?? d.status) ? { sources: [source] } : {}),
        agentPerMinute: options.agentPerMinute ?? d.agentPerMinute,
        classify,
        posting,
        observe: { run: onRun, inbox: onInbox },
        async start() {
          for (const st of await inbox.streams(ctx.agent)) await meet(st);
          for (const p of known()) await later(() => look(p));
          timer = setInterval(() => {
            for (const p of known())
              if (usageOf(p).parked) quietly(later(() => look(p)));
          }, options.checkMs ?? d.checkMs);
          (timer as { unref?: () => void }).unref?.();
        },
        async close() {
          if (timer) clearInterval(timer);
          await queue;
        },
      },
    };
  }
}
