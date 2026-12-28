/**
 * `contacts({ bridges, contacts })`: whom the agent can reach through
 * bridges, by name, and what keeps its conversations with other agents
 * from going on by themselves.
 *
 * - **By name.** `contact_send` writes to a contact in their current
 *   conversation, or starts one (`Bridge.open`); the agent never names a
 *   bridge or a chat. Replies in a conversation go with the inbox tools as
 *   anywhere.
 * - **Nobody else.** A stream bound to an outside chat takes what the agent
 *   writes only when the chat is a contact's. That holds for every tool:
 *   it is checked where the entry is written (`PluginParts.posting`).
 *   Streams with no outside chat are not its concern.
 * - **Budget.** For a contact that is an agent, the agent's turns for their
 *   conversations are counted since a person last showed attention in one
 *   of them: wrote there, or read on (their `seen` moved). At `notice` an
 *   event says so in the stream; at `limit` the conversations are parked
 *   (they wake no turns, and are not told during one) until a person shows
 *   attention, and another event says that. Nothing is read into what was
 *   said.
 * - **Bridges.** Their inbound side runs while the agent does, with their
 *   own place in the kit's store. Sending stays the host's
 *   (`inbox.sync`).
 *
 * A person sees a contact's conversations, and counts for the budget, as a
 * member of their streams: name them in `people`.
 */

import type { Block, ContextScope } from "@rien7/agent-context/core";
import {
  type AppendInput,
  type Binding,
  type EntryBody,
  entryLine,
  hashKey,
  InboxError,
  type InboxEvent,
  type InboxItem,
  inboxDefaults,
  type Member,
  oneLine,
  ref,
  type Stream,
} from "@rien7/agent-inbox";
import {
  type Bridge,
  BridgeError,
  type BridgePort,
  type BridgeState,
  type BridgeTarget,
} from "@rien7/agent-inbox/bridges";
import type { RunEvent, WakeClass } from "@rien7/agent-run";
import { defineTool, fail, ok, s } from "@rien7/agent-tools";
import { kitDefaults } from "../defaults.ts";
import { postAs } from "../post.ts";
import type { AgentPlugin, PluginContext, TurnScope } from "../types.ts";

export interface Contact {
  /** What the agent calls them; unique. */
  name: string;
  /** Who they are and what for, for the agent to choose by. */
  description: string;
  kind: "person" | "agent";
  /** The bridge that reaches them. */
  bridge: string;
  /** The chat that already exists with them. */
  target?: BridgeTarget;
  /** Who they are to `Bridge.open`, to start conversations; this or `target` is needed. */
  peer?: string;
  /** Their member id: what the bridge names as the author of their messages. Default: `name`. */
  member?: string;
  /** How far they are trusted, in the host's words: shown to the agent, and for the host's tool policies (`Contacts.of`). */
  trust?: string;
  /** For an agent. Default: kitDefaults.contacts.notice and limit. */
  budget?: { notice?: number; limit?: number };
  /**
   * Put their live status (working on a reply, gone) in the agent's
   * context, for conversations where they are the only one on the other
   * side. Default: not. An agent that sees who is working starts deciding
   * by that instead of by what was said.
   */
  status?: boolean;
}

/** An agent contact's budget, as it stands. */
export interface ContactUsage {
  /** Turns for their conversations since a person's attention. */
  turns: number;
  notice: number;
  limit: number;
  parked: boolean;
}

export interface ContactsText {
  /** The event at the notice level. */
  notice(contact: Contact, usage: ContactUsage): string;
  /** The event at the limit. */
  parked(contact: Contact, usage: ContactUsage): string;
  /** Why a post was refused: a chat that is not a contact's. */
  refused(): string;
  /** A contact's live status in the context (`Contact.status`). */
  status(contact: Contact, state: "working" | "gone"): string;
}

export const defaultContactsText: ContactsText = {
  notice: (c, u) =>
    `${u.turns} turns with ${oneLine(c.name)} since a person looked here; ${u.limit - u.turns} left before this conversation waits for one.`,
  parked: (c, u) =>
    `${u.turns} turns with ${oneLine(c.name)} since a person looked here. The conversation is parked: new messages wake nobody until a person reads or writes here.`,
  refused: () => "nobody in the contacts is reached by this chat",
  status: (_c, state) =>
    state === "working" ? "is working on a reply" : "is gone",
};

export interface ContactsOptions {
  /** The bridges contacts are reached through. */
  bridges: readonly Bridge[];
  /** Contacts given in code; more are kept in the agent's storage (`Contacts.save`). */
  contacts?: readonly Contact[];
  /** People who look on: members of every conversation created here. Their attention restarts the budget. */
  people?: readonly Member[];
  /**
   * What a conversation the agent opens with another agent starts with,
   * before its first message; null: nothing. Default: inboxDefaults.agents.note.
   */
  note?: string | null;
  text?: Partial<ContactsText>;
  /** Tool name prefix. Default: kitDefaults.contacts.prefix. */
  prefix?: string;
  /** Who writes the budget's events. Default: kitDefaults.contacts.member. */
  member?: Member;
  /** `Stream.kind` of the conversations created here. Default: kitDefaults.contacts.kind. */
  kind?: string;
  /** Default: kitDefaults.contacts.reconnectMs. */
  reconnectMs?: readonly number[];
  /** Default: kitDefaults.contacts.checkMs. */
  checkMs?: number;
  /** A bridge's `connect` failed (it is connected again later). */
  onError?: (bridge: string, error: unknown) => void;
}

export interface Contacts extends AgentPlugin {
  list(): readonly Contact[];
  /** Add a contact, or change one saved before; one given in code cannot be changed. */
  save(contact: Contact): Promise<void>;
  remove(name: string): Promise<void>;
  /** Whose conversation a stream is. */
  of(stream: string): Contact | null;
  /** An agent contact's budget; null: no such contact, or a person. */
  usage(name: string): ContactUsage | null;
}

/** What is kept per contact. */
interface Kept {
  /** Chats opened with them. */
  targets: BridgeTarget[];
  turns: number;
  /** How often attention started the count again (keys the events). */
  round: number;
  /** The last event written this round. */
  said?: "notice" | "parked";
  /** Per stream, up to where attention was looked for: the last seq, and each person's `seen`. */
  marks: Record<string, { seq: number; seen: Record<string, number> }>;
}

interface Conversation {
  contact: string;
  stream: Stream;
}

const sameChat = (a: BridgeTarget, b: BridgeTarget) =>
  a.chat === b.chat && (a.thread ?? null) === (b.thread ?? null);

function check(c: Contact, bridges: ReadonlyMap<string, Bridge>): void {
  const bad = (why: string) => {
    throw new Error(`contact ${c.name || "(unnamed)"}: ${why}`);
  };
  if (!c.name.trim() || c.name !== oneLine(c.name))
    bad("a name on one line is needed");
  if (!bridges.has(c.bridge)) bad(`no bridge ${c.bridge}`);
  if (!c.target && c.peer === undefined)
    bad("a target or a peer is needed to reach them");
  if (!c.target && !bridges.get(c.bridge)?.open)
    bad(`${c.bridge} cannot start conversations, so a target is needed`);
  for (const n of [c.budget?.notice, c.budget?.limit])
    if (n !== undefined && !(n >= 1)) bad("a budget is at least 1");
}

export function contacts(options: ContactsOptions): Contacts {
  const bridges = new Map(options.bridges.map((b) => [b.id, b]));
  if (bridges.size < options.bridges.length)
    throw new Error("two bridges have one id");
  const text = { ...defaultContactsText, ...options.text };
  const note =
    options.note === undefined ? inboxDefaults.agents.note : options.note;
  const prefix = options.prefix ?? kitDefaults.contacts.prefix;
  const member: Member = options.member ?? { ...kitDefaults.contacts.member };
  const people = options.people ?? [];
  const given = new Map<string, Contact>();
  for (const c of options.contacts ?? []) {
    check(c, bridges);
    if (given.has(c.name)) throw new Error(`two contacts are named ${c.name}`);
    given.set(c.name, c);
  }
  /** Everything about the agent it is installed in; null until set up. */
  let on: ReturnType<typeof install> | null = null;
  const installed = () => {
    if (!on) throw new Error("contacts is not set up");
    return on;
  };
  return {
    name: "contacts",
    list: () => installed().list(),
    save: (c) => installed().save(c),
    remove: (name) => installed().remove(name),
    of: (stream) => installed().of(stream),
    usage: (name) => installed().usage(name),
    async setup(ctx) {
      if (on) throw new Error("contacts is already set up for an agent");
      on = install(ctx);
      await on.load();
      return on.parts;
    },
  };

  function install(ctx: PluginContext) {
    const { inbox } = ctx;
    const kv = ctx.kv();
    const saved = new Map<string, Contact>();
    const kept = new Map<string, Kept>();
    /** The contacts' conversations, by stream. */
    const talks = new Map<string, Conversation>();
    const states = new Map<string, Exclude<BridgeState, "idle">>();
    const ctrl = new AbortController();
    let timer: ReturnType<typeof setInterval> | null = null;
    let running: Promise<unknown>[] = [];
    /** One change to what is kept at a time. */
    let queue: Promise<unknown> = Promise.resolve();
    const later = (f: () => Promise<void>) => {
      const p = queue.then(f);
      queue = p.catch(() => undefined);
      return p;
    };
    const quietly = (p: Promise<unknown>) => void p.catch(() => undefined);

    // One saved for a bridge that is not here now is kept, and not reachable.
    const list = () => [
      ...given.values(),
      ...[...saved.values()].filter(
        (c) => !given.has(c.name) && bridges.has(c.bridge),
      ),
    ];
    const get = (name: string) => list().find((c) => c.name === name);
    const memberOf = (c: Contact) => c.member ?? c.name;
    const keptOf = (name: string): Kept => {
      const k = kept.get(name) ?? {
        targets: [],
        turns: 0,
        round: 0,
        marks: {},
      };
      kept.set(name, k);
      return k;
    };
    const keep = (name: string) =>
      kv.put(`state/${name}`, structuredClone(keptOf(name)));

    const usageOf = (c: Contact): ContactUsage => {
      const limit = c.budget?.limit ?? kitDefaults.contacts.limit;
      const turns = keptOf(c.name).turns;
      return {
        turns,
        notice: c.budget?.notice ?? kitDefaults.contacts.notice,
        limit,
        parked: turns >= limit,
      };
    };

    /** The chat is one we have with them: given, or opened. */
    const hasChat = (c: Contact, b: BridgeTarget) =>
      (c.target !== undefined && sameChat(c.target, b)) ||
      (kept.get(c.name)?.targets.some((t) => sameChat(t, b)) ?? false);

    /** Who a stream's outside chat reaches, among the contacts. */
    function reached(b: Binding, stream: Stream): Contact | null {
      const there = list().filter((c) => c.bridge === b.bridge);
      const known = there.find((c) => hasChat(c, b));
      if (known) return known;
      // A chat they started: theirs when they are the only one on the other side.
      const others = stream.members.filter(
        (m) =>
          m.id !== ctx.agent &&
          m.kind !== "system" &&
          !people.some((p) => p.id === m.id),
      );
      return others.length === 1
        ? (there.find((c) => memberOf(c) === others[0]?.id) ?? null)
        : null;
    }

    /** Whose conversation it is; null: not one, or it reaches someone else too. */
    function contactOf(stream: Stream): Contact | null {
      const found = stream.bindings.map((b) => reached(b, stream));
      const first = found[0] ?? null;
      return found.every((c) => c !== null) ? first : null;
    }

    const track = (stream: Stream): Contact | null => {
      const c = contactOf(stream);
      if (c) talks.set(stream.id, { contact: c.name, stream });
      else talks.delete(stream.id);
      return c;
    };

    /** Every conversation, found again (contacts changed, or a start). */
    async function find() {
      talks.clear();
      for (const st of await inbox.streams(ctx.agent)) track(st);
    }

    const personsIn = (stream: Stream) =>
      stream.members.filter((m) => m.kind === "person").map((m) => m.id);

    /** A person looked: count from here. */
    function attention(name: string) {
      const c = get(name);
      const k = keptOf(name);
      if (c?.kind !== "agent" || k.turns === 0) return;
      const was = usageOf(c);
      k.turns = 0;
      k.round++;
      delete k.said;
      if (was.parked || was.turns >= was.notice)
        ctx.telemetry.point("attention", {
          contact: name,
          turns: was.turns,
          parked: was.parked,
        });
      if (was.parked) ctx.poke();
    }

    /**
     * Look in the record for attention that was not heard live: what
     * happened while down, and what other processes did.
     */
    async function look(name: string) {
      const k = keptOf(name);
      let found = false;
      for (const [id, t] of [...talks]) {
        if (t.contact !== name) continue;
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
      if (found) attention(name);
      await keep(name);
    }

    /** After a turn for them: say where the budget stands, once per level. */
    async function settle(name: string, streams: readonly string[]) {
      await look(name);
      const c = get(name);
      const k = keptOf(name);
      if (!c) return;
      const u = usageOf(c);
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
              text: text[level](c, u),
              data: {
                contact: name,
                budget: level,
                turns: u.turns,
                limit: u.limit,
              },
            },
            `contacts:${level}:${name}:${k.round}`,
            { kind: "event" },
          );
        } catch (e) {
          // Written before a restart, at another count: it is there.
          if (!(e instanceof InboxError && e.code === "conflict")) throw e;
        }
      k.said = level;
      await keep(name);
      ctx.telemetry.point("budget", {
        contact: name,
        level,
        turns: u.turns,
        limit: u.limit,
      });
    }

    /** The agent contacts a turn is for, with their streams in it. */
    function agentsIn(focus: readonly string[]): Map<string, string[]> {
      const out = new Map<string, string[]>();
      for (const id of focus) {
        const name = talks.get(id)?.contact;
        if (name === undefined || get(name)?.kind !== "agent") continue;
        out.set(name, [...(out.get(name) ?? []), id]);
      }
      return out;
    }

    function onRun(e: RunEvent) {
      if (e.kind === "turn_started" && e.turn.attempt === 1) {
        for (const name of agentsIn(e.turn.focus).keys()) {
          keptOf(name).turns++;
          quietly(later(() => keep(name)));
        }
      } else if (e.kind === "turn_ended")
        for (const [name, streams] of agentsIn(e.end.turn.focus))
          quietly(later(() => settle(name, streams)));
    }

    function onInbox(e: InboxEvent) {
      if (e.kind === "status") {
        if (e.stream === null) return;
        if (e.state === "idle") states.delete(e.stream);
        else states.set(e.stream, e.state);
      } else if (e.kind === "appended") {
        const c = track(e.stream);
        if (!c) return;
        const id = e.stream.id;
        const k = keptOf(c.name);
        const mark = k.marks[id] ?? { seq: 0, seen: {} };
        k.marks[id] = mark;
        const by = e.entry.author;
        if (by.kind === "person") {
          // Writing moves the writer's position when it was current.
          if ((mark.seen[by.id] ?? 0) >= e.entry.seq - 1)
            mark.seen[by.id] = e.entry.seq;
          attention(c.name);
        }
        if (mark.seq === e.entry.seq - 1) mark.seq = e.entry.seq;
        if (by.kind === "person") quietly(later(() => keep(c.name)));
      } else if (e.kind === "seen" && e.reader !== ctx.agent) {
        const t = talks.get(e.stream);
        if (!t) return;
        if (!personsIn(t.stream).includes(e.reader)) {
          // Someone who joined since: the stream says who they are.
          if (!t.stream.members.some((m) => m.id === e.reader))
            quietly(later(() => look(t.contact)));
          return;
        }
        const k = keptOf(t.contact);
        const mark = k.marks[e.stream] ?? { seq: 0, seen: {} };
        k.marks[e.stream] = mark;
        mark.seen[e.reader] = Math.max(mark.seen[e.reader] ?? 0, e.seen);
        attention(t.contact);
        quietly(later(() => keep(t.contact)));
      }
    }

    function classify(item: InboxItem): WakeClass | undefined {
      const c = get(talks.get(item.stream)?.contact ?? "");
      if (!c) return undefined;
      // People first: what they write is never held.
      if (item.messagesBy.person > 0) return "person";
      if (c.kind === "agent" && usageOf(c).parked) return "parked";
      // They look on, so nobody is mentioned and the stream is not a pair: it is still for the agent.
      return item.messagesBy.agent > 0 ? "agent" : undefined;
    }

    /** The agent writes: only to contacts, with the note before the first message it opens with. */
    async function posting(
      stream: Stream,
      input: AppendInput,
    ): Promise<{ refuse: string } | { body: EntryBody } | undefined> {
      if (stream.bindings.length === 0) return undefined;
      const c = contactOf(stream);
      if (!c) return { refuse: text.refused() };
      if (
        c.kind !== "agent" ||
        !note ||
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

    /** The stream of a chat with them, made when there is none. */
    async function streamFor(
      c: Contact,
      target: BridgeTarget,
      title?: string,
    ): Promise<string> {
      const binding: Binding = { bridge: c.bridge, ...target };
      const bound = await inbox.bound(binding);
      if (bound !== null) {
        const st = await inbox.stream(bound);
        if (!st?.members.some((m) => m.id === ctx.agent))
          throw new Error(
            `the chat with ${c.name} is another's conversation (${bound})`,
          );
        track(st);
        return bound;
      }
      const id = ["contact", c.bridge, target.chat, target.thread]
        .filter((x) => x !== undefined)
        .join(":");
      const stream: Stream = {
        id,
        kind: options.kind ?? kitDefaults.contacts.kind,
        title: title ?? c.name,
        members: [
          { id: ctx.agent, kind: "agent" },
          { id: memberOf(c), kind: c.kind, name: c.name },
          ...people.filter((p) => p.id !== memberOf(c)),
        ],
        bindings: [binding],
      };
      await inbox.saveStream(stream);
      track(stream);
      return id;
    }

    /** Their conversations, the latest first. */
    async function talksWith(name: string) {
      const all = [];
      for (const [id, t] of talks) {
        if (t.contact !== name) continue;
        const st = await inbox.stream(id);
        if (st) all.push(st);
      }
      return all.sort((a, b) => (b.lastAt ?? "").localeCompare(a.lastAt ?? ""));
    }

    /** A chat that exists has its stream from the start, so what comes in has somewhere to go. */
    async function settleIn(c: Contact) {
      if (c.target) await streamFor(c, c.target);
    }

    const names = {
      list: `${prefix}contact_list`,
      send: `${prefix}contact_send`,
    };
    const tools = [
      defineTool({
        name: names.list,
        description: `List who you can reach: name, kind, description, and the conversations with them. Write to one with ${names.send}.`,
        input: s.object({}),
        effect: "read",
        idempotent: true,
        run: async (_input, _ctx: { scope: TurnScope }) => {
          const out = [];
          const lines = [];
          for (const c of list()) {
            const streams = (await talksWith(c.name)).map((st) =>
              ref.stream(st.id),
            );
            const parked = c.kind === "agent" && usageOf(c).parked;
            out.push({
              name: c.name,
              description: c.description,
              kind: c.kind,
              ...(c.trust === undefined ? {} : { trust: c.trust }),
              streams,
              ...(parked ? { parked } : {}),
            });
            lines.push(
              `${c.name} [${c.kind}${c.trust === undefined ? "" : `; trust: ${oneLine(c.trust)}`}${parked ? "; parked until a person looks" : ""}]: ${oneLine(c.description)}${streams.length ? ` · ${streams.join(", ")}` : ""}`,
            );
          }
          return ok(out, lines.length ? lines.join("\n") : "No contacts.");
        },
      }),
      defineTool({
        name: names.send,
        description:
          "Write to a contact by name: in your latest conversation with them, or a new one when there is none. Sending returns at once; an answer, if one comes, arrives as a message in that conversation.",
        input: s.object({
          contact: s.string({ min: 1 }).describe("The contact's name."),
          text: s.string({ min: 1 }).describe("What to say."),
          new: s
            .boolean()
            .describe("Start a new conversation even if there is one.")
            .optional(),
          title: s.string().describe("A new conversation's title.").optional(),
        }),
        effect: "write",
        external: true,
        run: async (input, c: { scope: TurnScope }) => {
          const who = get(input.contact);
          if (!who)
            return fail("not_found", `no contact ${input.contact}`, {
              retry: "fix_input",
              details: { contacts: list().map((x) => x.name) },
            });
          let stream = input.new
            ? undefined
            : (await talksWith(who.name))[0]?.id;
          if (stream === undefined) {
            const bridge = bridges.get(who.bridge);
            if (!bridge?.open || who.peer === undefined)
              return fail(
                "invalid_input",
                `no new conversation can be started with ${who.name}; write in the one there is`,
                { issues: [{ path: "new", message: "not available" }] },
              );
            const title = input.title ? oneLine(input.title) : undefined;
            let target: BridgeTarget;
            try {
              target = await bridge.open(
                who.peer,
                title === undefined ? {} : { title },
              );
            } catch (e) {
              return fail(
                "unavailable",
                `could not start a conversation with ${who.name}: ${e instanceof Error ? e.message : e}`,
                {
                  retry:
                    e instanceof BridgeError && !e.retryable
                      ? "never"
                      : "later",
                },
              );
            }
            const k = keptOf(who.name);
            if (!k.targets.some((t) => sameChat(t, target)))
              k.targets.push(target);
            await later(() => keep(who.name));
            stream = await streamFor(who, target, title);
          }
          try {
            const r = await inbox.append(stream, {
              author: c.scope.agent,
              body: { text: input.text.trim() },
              key: hashKey(
                `${c.scope.turn}\u0000${stream}\u0000${input.text.trim()}`,
              ),
            });
            if (r.status === "held")
              return fail(
                "held",
                "others wrote there after what you read; nothing was sent",
                {
                  retry: "fix_input",
                  details: { entries: r.entries.map(entryLine) },
                },
              );
            return ok(
              { stream: ref.stream(stream), seq: r.entry.seq, id: r.entry.id },
              `Sent as #${r.entry.seq} in ${ref.stream(stream)}.`,
            );
          } catch (e) {
            if (e instanceof InboxError)
              return fail(
                e.code === "conflict" ? "conflict" : "denied",
                e.message,
              );
            throw e;
          }
        },
      }),
    ];

    /** Live status in the context: only where a contact asks for it and is alone on the other side. */
    const source = {
      id: "contacts",
      async blocks(scope: ContextScope): Promise<Block[]> {
        if (scope.opening) return [];
        const lines: string[] = [];
        for (const [id, state] of states) {
          const t = talks.get(id);
          const c = t && get(t.contact);
          if (!t || !c?.status) continue;
          const others = t.stream.members.filter(
            (m) =>
              m.id !== ctx.agent &&
              m.kind !== "system" &&
              !people.some((p) => p.id === m.id),
          );
          if (others.length > 1) continue;
          lines.push(
            `${oneLine(c.name)} (${ref.stream(id)}) ${text.status(c, state)}`,
          );
        }
        return lines.length
          ? [
              {
                id: "contacts.status",
                source: "contacts",
                delivery: "turn",
                standing: "live",
                text: lines.join("\n"),
                summary: `${lines.length} contact(s) working or gone`,
              },
            ]
          : [];
      },
    };

    /**
     * What a bridge's messages go through: a contact is what the host says
     * it is, and in the chat of one that is an agent nobody is a person but
     * those in `people`. Otherwise the other side could restart its own
     * budget by calling an author a person.
     */
    function portOf(bridge: Bridge): BridgePort {
      const port = inbox.port(bridge.id, { kv: ctx.bridgeKv(bridge.id) });
      return {
        ...port,
        ingest: (input) => {
          const { author } = input;
          const there = list().filter((c) => c.bridge === bridge.id);
          const self = there.find((c) => memberOf(c) === author.id);
          const chat = there.find((c) => hasChat(c, input));
          const kind =
            self?.kind ??
            (chat?.kind === "agent" && !people.some((p) => p.id === author.id)
              ? "agent"
              : author.kind);
          return port.ingest({ ...input, author: { ...author, kind } });
        },
      };
    }

    /** Keep a bridge connected until closed. */
    async function connected(bridge: Bridge) {
      const waits = options.reconnectMs ?? kitDefaults.contacts.reconnectMs;
      const port = portOf(bridge);
      for (let n = 0; !ctrl.signal.aborted; ) {
        const began = Date.now();
        try {
          await bridge.connect?.(port, ctrl.signal);
        } catch (e) {
          if (!ctrl.signal.aborted) options.onError?.(bridge.id, e);
        }
        // What it said of the other side no longer holds.
        for (const [id, t] of talks)
          if (t.stream.bindings.some((b) => b.bridge === bridge.id))
            states.delete(id);
        if (ctrl.signal.aborted) return;
        // One that held for longer than its wait starts over.
        const lasted = Date.now() - began;
        if (lasted > (waits[Math.min(n, waits.length - 1)] ?? 0)) n = 0;
        const wait = waits[Math.min(n++, waits.length - 1)] ?? 0;
        await pause(wait, ctrl.signal);
      }
    }

    return {
      list,
      usage: (name: string) => {
        const c = get(name);
        return c?.kind === "agent" ? usageOf(c) : null;
      },
      of: (stream: string) => get(talks.get(stream)?.contact ?? "") ?? null,
      async save(c: Contact) {
        check(c, bridges);
        if (given.has(c.name))
          throw new Error(`contact ${c.name} is given in code`);
        saved.set(c.name, structuredClone(c));
        await kv.put("book", [...saved.values()]);
        await settleIn(c);
        await find();
        ctx.poke();
      },
      async remove(name: string) {
        if (given.has(name))
          throw new Error(`contact ${name} is given in code`);
        saved.delete(name);
        await kv.put("book", [...saved.values()]);
        await find();
      },
      async load() {
        // One whose bridge is not here now is kept, and not reachable.
        for (const c of ((await kv.get("book")) as Contact[] | undefined) ?? [])
          saved.set(c.name, c);
        for (const c of list()) {
          const k = (await kv.get(`state/${c.name}`)) as Kept | undefined;
          if (k) kept.set(c.name, k);
        }
      },
      parts: {
        tools: [{ tools, scope: (t: TurnScope) => t }],
        sources: [source],
        classify,
        posting,
        observe: { run: onRun, inbox: onInbox },
        async start() {
          for (const c of list()) await settleIn(c);
          await find();
          for (const c of list()) {
            if (c.kind !== "agent") continue;
            await later(() => look(c.name));
          }
          timer = setInterval(() => {
            for (const c of list())
              if (c.kind === "agent" && usageOf(c).parked)
                quietly(later(() => look(c.name)));
          }, options.checkMs ?? kitDefaults.contacts.checkMs);
          (timer as { unref?: () => void }).unref?.();
          running = [...bridges.values()]
            .filter((b) => b.connect)
            .map((b) => connected(b));
        },
        async close() {
          ctrl.abort();
          if (timer) clearInterval(timer);
          await Promise.race([
            Promise.all(running),
            pause(kitDefaults.contacts.closeMs),
          ]);
          await queue;
        },
      },
    };
  }
}

/** Resolves after `ms`, or once `signal` aborts. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((r) => {
    if (signal?.aborted) return r();
    const t = setTimeout(done, ms);
    (t as { unref?: () => void }).unref?.();
    function done() {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      r();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}
