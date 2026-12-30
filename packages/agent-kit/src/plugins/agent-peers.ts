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
import { keySegment, nameBefore } from "../keys.ts";
import { postAs } from "../post.ts";
import { dictOf, isCount, isObject } from "../shape.ts";
import type { AgentPlugin, PluginContext, PluginRun } from "../types.ts";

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

type Mark = Kept["marks"][string];
const isMark = (v: unknown): v is Mark =>
  isObject(v) && isCount(v.seq) && isObject(v.seen);
/** What was kept, as far as it is what it should be; nothing kept: from the start. */
function asKept(v: unknown): Kept {
  const k = isObject(v) ? v : {};
  const marks = dictOf(k.marks, isMark);
  for (const [id, m] of Object.entries(marks))
    marks[id] = { seq: m.seq, seen: dictOf(m.seen, isCount) };
  return {
    turns: isCount(k.turns) ? k.turns : 0,
    round: isCount(k.round) ? k.round : 0,
    ...(k.said === "notice" || k.said === "parked" ? { said: k.said } : {}),
    marks,
  };
}
const markOf = (k: Kept, stream: string): Mark => {
  k.marks[stream] ??= { seq: 0, seen: dictOf(null, isCount) };
  return k.marks[stream];
};
/** Positions only go up, so the further one stands, whoever has it. */
function markIn(k: Kept, stream: string, by: Mark): void {
  const m = markOf(k, stream);
  m.seq = Math.max(m.seq, by.seq);
  for (const [p, seen] of Object.entries(by.seen))
    m.seen[p] = Math.max(m.seen[p] ?? 0, seen);
}

/** The count starts again. */
function reset(k: Kept): void {
  if (k.turns === 0) return;
  k.turns = 0;
  k.round++;
  delete k.said;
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
    runs: true,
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
      const k = kept.get(peer) ?? asKept(null);
      kept.set(peer, k);
      return k;
    };
    const stateKey = (peer: string) => `state/${keySegment(peer)}`;
    /** Where an earlier version kept it, when that was elsewhere, and what is there. */
    const before = async (peer: string) => {
      const was = nameBefore(peer);
      if (was === null) return null;
      const value = await kv.get(`state/${was}`);
      return value === undefined ? null : { key: `state/${was}`, value };
    };

    /** Changes made here and not stored yet, by peer. */
    const unsaved = new Map<string, ((k: Kept) => void)[]>();
    /**
     * Change what is kept of a peer: here now, and with `save` in the store,
     * over what is there by then (another process may have changed it). So
     * `f` is called several times.
     */
    function change(peer: string, f: (k: Kept) => void): void {
      f(keptOf(peer));
      const mine = unsaved.get(peer) ?? [];
      unsaved.set(peer, mine);
      mine.push(f);
    }
    /** Store what was changed; one that fails is stored with the next. In `later`'s turn. */
    async function save(peer: string) {
      const mine = unsaved.get(peer) ?? [];
      const n = mine.length;
      const old = await before(peer);
      const now = await kv.update(stateKey(peer), (v) => {
        const k = asKept(v ?? old?.value);
        for (const f of mine.slice(0, n)) f(k);
        for (const [id, m] of Object.entries(keptOf(peer).marks))
          markIn(k, id, m);
        return k;
      });
      mine.splice(0, n);
      if (old) await kv.put(old.key, undefined);
      // What is there now, with what changed here since.
      const next = asKept(now);
      for (const f of mine) f(next);
      for (const [id, m] of Object.entries(keptOf(peer).marks))
        markIn(next, id, m);
      const was = usageOf(peer);
      kept.set(peer, next);
      // Another process heard a person: what waited here may go on.
      if (was.parked && !usageOf(peer).parked) ctx.poke();
    }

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
        const k = (await kv.get(stateKey(p.id))) ?? (await before(p.id))?.value;
        if (k !== undefined && !kept.has(p.id)) kept.set(p.id, asKept(k));
      }
    }

    /** Change what is kept in a way that may start the count again (a person looked), and tell when it did. */
    function looking(peer: string, f: (k: Kept) => void) {
      const was = usageOf(peer);
      change(peer, f);
      if (was.turns === 0 || usageOf(peer).turns > 0) return;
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
     * happened while down, and what other processes did. Streams that are
     * gone, or that the peer left, are forgotten, and so are all but the
     * `kitDefaults.agentPeers.marks` that were last written in.
     */
    async function look(peer: string) {
      const found: { id: string; at: string; person: number; mark: Mark }[] =
        [];
      for (const [id, t] of [...talks]) {
        if (!peersIn(t.stream).some((p) => p.id === peer)) continue;
        const st = await inbox.stream(id);
        if (!st || !track(st)) continue;
        const seen = dictOf(null, isCount);
        for (const p of personsIn(st))
          seen[p] = (await inbox.cursor(p, id)).seen;
        /** The last entry of a person's. */
        let person = 0;
        for (
          let after = keptOf(peer).marks[id]?.seq ?? st.seq;
          after < st.seq;
        ) {
          const page = await inbox.history(id, { after, limit: 200 });
          if (page.length === 0) break;
          for (const e of page)
            if (e.author.kind === "person") person = Math.max(person, e.seq);
          after = page.at(-1)?.seq ?? st.seq;
        }
        found.push({
          id,
          at: st.lastAt ?? "",
          person,
          mark: { seq: st.seq, seen },
        });
      }
      found.sort((a, b) => b.at.localeCompare(a.at));
      const stays = new Set(
        found.slice(0, kitDefaults.agentPeers.marks).map((x) => x.id),
      );
      looking(peer, (k) => {
        // Against what was known there: heard live, or by another process, it is no news.
        const news = found.some(({ id, person, mark }) => {
          const m = k.marks[id];
          return (
            m !== undefined &&
            (person > m.seq ||
              Object.entries(mark.seen).some(([p, n]) => n > (m.seen[p] ?? 0)))
          );
        });
        for (const { id, mark } of found) markIn(k, id, mark);
        for (const id of Object.keys(k.marks))
          if (!stays.has(id)) delete k.marks[id];
        if (news) reset(k);
      });
      await save(peer);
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
      const { round } = k;
      change(peer.id, (x) => {
        if (x.round === round) x.said = level;
      });
      await save(peer.id);
      ctx.telemetry.point("budget", {
        peer: peer.id,
        level,
        turns: u.turns,
        limit: u.limit,
      });
    }

    /** What peers wrote and the agent read no longer waits, unless someone else does there too. */
    async function release(run: string | null) {
      for (const it of await inbox.list(ctx.agent)) {
        const t = talks.get(it.stream);
        if (!t || it.waiting === 0) continue;
        // What another run has read is that one's to be done with.
        if (ctx.runOf(t.stream) !== run) continue;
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
        change(peer, (k) => {
          k.turns++;
        });
        quietly(later(() => save(peer)));
      }
    };

    function onRun(e: RunEvent, run: string | null) {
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
        if (options.readIsEnough ?? d.readIsEnough)
          quietly(later(() => release(run)));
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
          const { id } = e.stream;
          const mark = markOf(keptOf(peer), id);
          // Writing moves the writer's position when it was current.
          if (
            by.kind === "person" &&
            (mark.seen[by.id] ?? 0) >= e.entry.seq - 1
          )
            mark.seen[by.id] = Math.max(mark.seen[by.id] ?? 0, e.entry.seq);
          if (mark.seq === e.entry.seq - 1) mark.seq = e.entry.seq;
          if (by.kind !== "person") continue;
          const here: Mark = { seq: mark.seq, seen: { ...mark.seen } };
          looking(peer, (k) => {
            markIn(k, id, here);
            reset(k);
          });
          quietly(later(() => save(peer)));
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
          const { stream, reader, seen } = e;
          looking(p, (k) => {
            const m = markOf(k, stream);
            m.seen[reader] = Math.max(m.seen[reader] ?? 0, seen);
            reset(k);
          });
          quietly(later(() => save(p)));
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
    const sourceFor = (run: string | null) => ({
      id: "agent-peers",
      async blocks(scope: ContextScope): Promise<Block[]> {
        if (scope.opening) return [];
        const lines: string[] = [];
        for (const [id, state] of states) {
          const t = talks.get(id);
          const [peer, ...more] = peersIn(t?.stream);
          if (!t || !peer || more.length > 0 || t.group) continue;
          if (run !== null && ctx.runOf(t.stream) !== run) continue;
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
    });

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
          looking(peer, reset);
          await save(peer);
        }),
      parts: {
        ...((options.status ?? d.status)
          ? { run: ({ id }: PluginRun) => ({ sources: [sourceFor(id)] }) }
          : {}),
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
