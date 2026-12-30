/**
 * `contacts({ contacts })`: who someone is, and how to reach them. Nothing
 * else: what keeps conversations with other agents in bounds is
 * `agentPeers`, who may be written to is the kit's `writesTo`, and running
 * bridges is `createAgent({ bridges })`.
 *
 * - **Who.** A contact lists the identities that are theirs on each bridge,
 *   and is one member, whose id is the contact's name. An identity nobody
 *   lists is a stranger: it stays what the platform calls it.
 * - **Where.** A chat a contact starts gets a stream (`route`), named as
 *   the chat is there when it has a name, else after them; `starts` says
 *   which do. A stranger's is left to the inbox's own `route`.
 * - **By name.** `contact_send` writes to a contact in their latest
 *   conversation, or starts one; the agent never names a bridge or a chat.
 *   Replies there go with the inbox tools as anywhere.
 */

import {
  type Binding,
  entryLine,
  hashKey,
  type Identify,
  type Inbox,
  InboxError,
  type InboxEvent,
  type IngestInput,
  type Member,
  oneLine,
  type Route,
  ref,
  type Stream,
} from "@rien7/agent-inbox";
import {
  type Bridge,
  BridgeError,
  type BridgeTarget,
} from "@rien7/agent-inbox/bridges";
import { defineTool, fail, ok, s } from "@rien7/agent-tools";
import { kitDefaults } from "../defaults.ts";
import { keySegment, nameBefore } from "../keys.ts";
import { kvRows } from "../rows.ts";
import { isObject, isString, listOf } from "../shape.ts";
import type {
  AgentPlugin,
  PluginContext,
  PluginRun,
  TurnScope,
} from "../types.ts";

/** Someone the agent knows, its owner included. */
export interface Contact {
  /** What the agent calls them, and their member id in the inbox; unique. */
  name: string;
  /** Who they are and what for, for the agent to choose by. */
  description: string;
  /** Holds whatever a bridge says of them. */
  kind: "person" | "agent";
  /** What they are on each bridge (`IngestInput.author.id`). Empty: they are met only in the record. */
  identities: readonly { bridge: string; id: string }[];
  /** How a conversation with them starts: a chat that exists, or a peer to `open` one with. Absent: only they can start one. */
  reach?: { bridge: string; target?: BridgeTarget; peer?: string };
}

export interface ContactsOptions {
  /** Contacts given in code; more are kept in the agent's storage (`Contacts.save`). */
  contacts?: readonly Contact[];
  /** Tool name prefix. Default: kitDefaults.contacts.prefix. */
  prefix?: string;
  /** `Stream.kind` of the conversations created here. Default: kitDefaults.contacts.kind. */
  kind?: string;
  /** Whether what a contact says in a chat that has no stream begins one (`route`); false leaves it to the inbox's own. Default: always. */
  starts?: (input: IngestInput) => boolean;
}

export interface Contacts extends AgentPlugin {
  list(): readonly Contact[];
  /** Add a contact, or change one saved before; one given in code cannot be changed. */
  save(contact: Contact): Promise<void>;
  remove(name: string): Promise<void>;
  /** Whose conversation a stream is. */
  of(stream: string): Contact | null;
  /**
   * The hooks for a host that runs its bridges itself (`runBridges`, or an
   * inbox of the agent's own); `createAgent({ bridges })` uses them already.
   * `route` goes by the member `identify` gave, so use both.
   */
  identify: Identify;
  route: Route;
}

const sameChat = (a: Binding, b: Binding) =>
  a.bridge === b.bridge &&
  a.chat === b.chat &&
  (a.thread ?? null) === (b.thread ?? null);

const bindingOf = (bridge: string, t: BridgeTarget): Binding => ({
  bridge,
  chat: t.chat,
  ...(t.thread === undefined ? {} : { thread: t.thread }),
});

const chatKey = (b: Binding) =>
  JSON.stringify([b.bridge, b.chat, b.thread ?? null]);

const isBinding = (v: unknown): v is Binding =>
  isObject(v) &&
  isString(v.bridge) &&
  isString(v.chat) &&
  (v.thread === undefined || isString(v.thread));

const isContact = (v: unknown): v is Contact =>
  isObject(v) &&
  isString(v.name) &&
  isString(v.description) &&
  (v.kind === "person" || v.kind === "agent") &&
  Array.isArray(v.identities) &&
  v.identities.every(
    (i) => isObject(i) && isString(i.bridge) && isString(i.id),
  ) &&
  (v.reach === undefined || (isObject(v.reach) && isString(v.reach.bridge)));

/**
 * The newest of the chats opened with a contact, each once. An older one is
 * still theirs by its stream, whose members they are; this list says it of a
 * chat whatever its stream says.
 */
function latest(chats: readonly Binding[]): Binding[] {
  const out = new Map<string, Binding>();
  for (const b of chats) {
    out.delete(chatKey(b));
    out.set(chatKey(b), b);
  }
  return [...out.values()].slice(-kitDefaults.contacts.opened);
}

/** The id of a stream made here for a chat. */
const streamId = (b: Binding) =>
  ["contact", b.bridge, b.chat, b.thread]
    .filter((x) => x !== undefined)
    .join(":");

const bad = (c: Contact, why: string) =>
  new Error(`contact ${c.name || "(unnamed)"}: ${why}`);

/** What must hold of a contact whatever the bridges are. */
function check(c: Contact, others: Iterable<Contact>): void {
  if (!c.name.trim() || c.name !== oneLine(c.name))
    throw bad(c, "a name on one line is needed");
  if (c.reach && !c.reach.target && c.reach.peer === undefined)
    throw bad(c, "`reach` needs a target or a peer");
  for (const o of others)
    for (const i of o.name === c.name ? [] : o.identities)
      if (c.identities.some((x) => x.bridge === i.bridge && x.id === i.id))
        throw bad(c, `${i.bridge}:${i.id} is ${o.name}'s already`);
}

export function contacts(options: ContactsOptions = {}): Contacts {
  const prefix = options.prefix ?? kitDefaults.contacts.prefix;
  const given = new Map<string, Contact>();
  for (const c of options.contacts ?? []) {
    if (given.has(c.name)) throw new Error(`two contacts are named ${c.name}`);
    check(c, given.values());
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
    runs: true,
    list: () => installed().list(),
    save: (c) => installed().save(c),
    remove: (name) => installed().remove(name),
    of: (stream) => installed().of(stream),
    identify: (who) => installed().identify(who),
    route: (input) => installed().route(input),
    async setup(ctx) {
      if (on) throw new Error("contacts is already set up for an agent");
      const mine = install(ctx);
      await mine.load();
      on = mine;
      return mine.parts;
    },
  };

  function install(ctx: PluginContext) {
    const { inbox } = ctx;
    const kv = ctx.kv();
    const book = kvRows<Contact>(kv, {
      key: "book",
      id: (c) => c.name,
      is: isContact,
    });
    /** The chats opened with one, oldest first: `opened/<name>`. */
    const openedAt = (name: string) => `opened/${keySegment(name)}`;
    /** Where an earlier version kept them, when that was elsewhere. */
    const openedBefore = (name: string) => {
      const was = nameBefore(name);
      return was === null ? null : `opened/${was}`;
    };
    const bridges = new Map<string, Bridge>(ctx.bridges.map((b) => [b.id, b]));
    const saved = new Map<string, Contact>();
    /** Chats the agent opened, by contact. */
    const opened = new Map<string, Binding[]>();
    /** Chats a contact began, by chat: read off the streams made for them. */
    const begun = new Map<string, string>();
    /** The contacts' conversations, by stream. */
    const talks = new Map<string, string>();

    const list = () => [
      ...given.values(),
      ...[...saved.values()].filter((c) => !given.has(c.name)),
    ];
    const get = (name: string) => given.get(name) ?? saved.get(name);

    /** With the agent and the bridges it has: who is it, and can they be reached. */
    function fits(c: Contact) {
      if (c.name === ctx.agent) throw bad(c, "that is the agent itself");
      if (!c.reach) return;
      const bridge = bridges.get(c.reach.bridge);
      if (!bridge) throw bad(c, `no bridge ${c.reach.bridge}`);
      if (!c.reach.target && !bridge.open)
        throw bad(
          c,
          `${bridge.id} cannot start conversations, so a target is needed`,
        );
    }

    /** Whose chat it is by what the host or the agent did: given, or opened with them. */
    const ours = (b: Binding): Contact | null =>
      list().find(
        (c) =>
          (c.reach?.target !== undefined &&
            sameChat(bindingOf(c.reach.bridge, c.reach.target), b)) ||
          opened.get(c.name)?.some((x) => sameChat(x, b)),
      ) ?? null;
    /** The same, or whoever began it. */
    const owner = (b: Binding): Contact | null =>
      ours(b) ?? get(begun.get(chatKey(b)) ?? "") ?? null;

    /** Who a member is: also one that wrote before the contact was saved, still under the platform's id. */
    const known = (m: Member, stream: Stream): Contact | null =>
      get(m.id) ??
      list().find((c) =>
        c.identities.some(
          (i) =>
            i.id === m.id && stream.bindings.some((b) => b.bridge === i.bridge),
        ),
      ) ??
      null;

    const others = (stream: Stream) =>
      stream.members
        .filter((m) => m.id !== ctx.agent && m.kind !== "system")
        .map((m) => known(m, stream));

    /** An outside chat of a stream reaches contacts and nobody else, as far as can be told. */
    function knows(stream: Stream, to: Binding): boolean {
      if (ours(to)) return true;
      // Who is in the stream says nothing of a chat that is not its own.
      if (!stream.bindings.some((b) => sameChat(b, to))) return false;
      // One they started, or a host's: strangers may be in it.
      const there = others(stream);
      return there.length > 0 && there.every((c) => c !== null);
    }

    /** Whose conversation it is; null: not one, or a stranger's too. */
    function contactOf(stream: Stream): Contact | null {
      const { bindings } = stream;
      if (!bindings.length || !bindings.every((b) => knows(stream, b)))
        return null;
      for (const b of bindings) {
        const c = owner(b);
        if (c) return c;
      }
      const there = new Set(others(stream));
      return there.size === 1 ? ([...there][0] ?? null) : null;
    }

    const track = (stream: Stream) => {
      for (const b of stream.bindings)
        if (stream.id === streamId(b)) {
          const first = others(stream).find((c) => c !== null);
          if (first) begun.set(chatKey(b), first.name);
        }
      const c = contactOf(stream);
      if (c) talks.set(stream.id, c.name);
      else talks.delete(stream.id);
    };

    /** Every conversation, found again (contacts changed, or a start). */
    async function find() {
      talks.clear();
      begun.clear();
      for (const st of await inbox.streams(ctx.agent)) track(st);
    }

    const identify = ((who) => {
      const c = list().find((x) =>
        x.identities.some((i) => i.bridge === who.bridge && i.id === who.id),
      );
      // The name shown there is anyone's to choose; the contact's is the host's.
      if (c) return { id: c.name, kind: c.kind, name: c.name };
      // A platform's id that happens to be, or was chosen to be, a member's here.
      const taken = who.id === ctx.agent || get(who.id) !== undefined;
      // In the chat of a contact that is an agent, whom it brings along is no
      // person: a person's attention lets two agents go on (`agentPeers`).
      const brought =
        who.kind === "person" &&
        owner(bindingOf(who.bridge, who))?.kind === "agent";
      if (!taken && !brought) return null;
      return {
        id: taken ? `${who.bridge}:${who.id}` : who.id,
        kind: brought ? "agent" : (who.kind ?? "person"),
        ...(who.name === undefined ? {} : { name: who.name }),
      };
    }) satisfies Identify;

    const streamOf = (
      c: Contact,
      binding: Binding,
      title?: string,
    ): Stream => ({
      id: streamId(binding),
      kind: options.kind ?? kitDefaults.contacts.kind,
      title: title ?? c.name,
      members: [
        { id: ctx.agent, kind: "agent" },
        { id: c.name, kind: c.kind, name: c.name },
      ],
      bindings: [binding],
    });

    const route = ((input) => {
      const c = get(input.author.id);
      if (!c || input.kind === "edit" || input.kind === "retract") return null;
      if (options.starts && !options.starts(input)) return null;
      return streamOf(c, bindingOf(input.bridge, input), input.chatName);
    }) satisfies Route;

    /** The stream of a chat with them, made when there is none. */
    async function streamFor(
      c: Contact,
      binding: Binding,
      title?: string,
    ): Promise<string> {
      const bound = await inbox.bound(binding);
      if (bound === null) {
        const stream = streamOf(c, binding, title);
        await inbox.saveStream(stream);
        track(stream);
        return stream.id;
      }
      const st = await inbox.stream(bound);
      if (!st?.members.some((m) => m.id === ctx.agent))
        throw new Error(
          `the chat with ${c.name} is another's conversation (${bound})`,
        );
      track(st);
      return bound;
    }

    /** Their conversations, the latest first. */
    async function talksWith(name: string, there = inbox) {
      const all = [];
      for (const [id, who] of talks) {
        if (who !== name) continue;
        const st = await there.stream(id);
        if (st) all.push(st);
      }
      return all.sort((a, b) => (b.lastAt ?? "").localeCompare(a.lastAt ?? ""));
    }

    /** A chat that exists has its stream from the start, so what comes in has somewhere to go. */
    async function settleIn(c: Contact) {
      // One saved for a bridge that is not here now is kept, and not reached.
      if (c.reach?.target && bridges.has(c.reach.bridge))
        await streamFor(c, bindingOf(c.reach.bridge, c.reach.target));
    }

    /** A new conversation with them: its stream, or why there is none. */
    async function open(c: Contact, title: string | undefined) {
      const bridge = c.reach && bridges.get(c.reach.bridge);
      if (!bridge?.open || c.reach?.peer === undefined)
        return fail(
          "invalid_input",
          `no new conversation can be started with ${c.name}; write in one there is`,
          { issues: [{ path: "contact", message: "not available" }] },
        );
      let target: BridgeTarget;
      try {
        target = await bridge.open(
          c.reach.peer,
          title === undefined ? {} : { title },
        );
      } catch (e) {
        return fail(
          "unavailable",
          `could not start a conversation with ${c.name}: ${e instanceof Error ? e.message : e}`,
          {
            retry: e instanceof BridgeError && !e.retryable ? "never" : "later",
          },
        );
      }
      const binding = bindingOf(bridge.id, target);
      const before = opened.get(c.name) ?? [];
      opened.set(c.name, latest([...before, binding]));
      const kept = await kv.update(openedAt(c.name), (v) =>
        latest([...(v === undefined ? before : listOf(v, isBinding)), binding]),
      );
      opened.set(c.name, listOf(kept, isBinding));
      const old = openedBefore(c.name);
      if (old) await kv.put(old, undefined);
      return streamFor(c, binding, title);
    }

    const names = {
      list: `${prefix}contact_list`,
      send: `${prefix}contact_send`,
    };
    /** `view`: the inbox as the run has it whose tools they are. */
    const toolsFor = (view: Inbox) => [
      defineTool({
        name: names.list,
        description: `List who you know: name, kind, description, and the conversations with them. Write to one with ${names.send}.`,
        input: s.object({}),
        effect: "read",
        idempotent: true,
        run: async (_input, _ctx: { scope: TurnScope }) => {
          const out = [];
          const lines = [];
          for (const c of list()) {
            const streams = (await talksWith(c.name, view)).map((st) =>
              ref.stream(st.id),
            );
            out.push({
              name: c.name,
              description: c.description,
              kind: c.kind,
              streams,
            });
            lines.push(
              `${c.name} [${c.kind}]: ${oneLine(c.description)}${streams.length ? ` · ${streams.join(", ")}` : ""}`,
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
          // One of another run's, when it has none: to write there is refused, and no second one is begun.
          const there = input.new
            ? undefined
            : (
                (await talksWith(who.name, view))[0] ??
                (await talksWith(who.name))[0]
              )?.id;
          const stream =
            there ??
            (await open(who, input.title ? oneLine(input.title) : undefined));
          if (typeof stream !== "string") return stream;
          try {
            const r = await view.append(stream, {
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

    return {
      list,
      identify,
      route,
      of: (stream: string) => get(talks.get(stream) ?? "") ?? null,
      async save(c: Contact) {
        if (given.has(c.name))
          throw new Error(`contact ${c.name} is given in code`);
        check(c, list());
        fits(c);
        saved.set(c.name, structuredClone(c));
        await book.put(c);
        await settleIn(c);
        await find();
        ctx.poke();
      },
      async remove(name: string) {
        if (given.has(name))
          throw new Error(`contact ${name} is given in code`);
        saved.delete(name);
        // The next one of that name is somebody else.
        opened.delete(name);
        await book.remove(name);
        await kv.put(openedAt(name), undefined);
        const old = openedBefore(name);
        if (old) await kv.put(old, undefined);
        await find();
      },
      async load() {
        for (const c of given.values()) fits(c);
        const kept = await book.all();
        for (const c of kept.sort((a, b) => (a.name < b.name ? -1 : 1)))
          saved.set(c.name, c);
        for (const c of list()) {
          const old = openedBefore(c.name);
          const k =
            (await kv.get(openedAt(c.name))) ?? (old && (await kv.get(old)));
          const chats = latest(listOf(k, isBinding));
          if (chats.length > 0) opened.set(c.name, chats);
        }
      },
      parts: {
        run: (r: PluginRun) => ({
          tools: [{ tools: toolsFor(r.inbox), scope: (t: TurnScope) => t }],
        }),
        identify,
        route,
        knows,
        observe: {
          inbox: (e: InboxEvent) => {
            if (e.kind === "appended") track(e.stream);
          },
        },
        async start() {
          for (const c of list()) await settleIn(c);
          await find();
        },
      },
    };
  }
}
