/**
 * Serves the bridge protocol (`wire.ts`) over an inbox: whoever speaks it
 * takes part in the streams it is bound to, as one of their members.
 *
 * - A bearer says who a peer is; the host knows which (`peer`). What the
 *   peer writes is written as that member, whatever it says.
 * - What goes to a peer is what the inbox sends to its chat (`deliver`):
 *   events of the record do not, unless the host says so.
 * - Membership is permission: a peer reads and writes only streams it is a
 *   member of, through its own bindings; it changes only its own messages.
 * - The record is the only state. What goes to a peer is read from the
 *   record's order, from the cursor the peer gives, so nothing is kept per
 *   connection and a peer that was away catches up. What it was given is
 *   marked sent through the record's own sync.
 * - What an agent here is doing is told only of agents the host follows
 *   (`follow`), only to peers it shows it to (`activity`), and live: it is
 *   read from the agent's snapshot and the record each time.
 *
 * No server is started here: `fetch` answers a request, for whatever the
 * host serves HTTP with. An event stream stays open, so a host whose
 * server ends quiet connections lets these be quiet for longer than
 * `heartbeatMs`.
 */

import {
  type Binding,
  type Entry,
  type Inbox,
  InboxError,
  type Member,
  type Stream,
  type StreamState,
} from "@rien7/agent-inbox";
import type {
  Bridge,
  BridgeState,
  BridgeTarget,
  OutAction,
} from "@rien7/agent-inbox/bridges";
import { bridgesDefaults } from "../defaults.ts";
import {
  type ActivityPart,
  type ActivityShare,
  type ActivitySource,
  follower,
  partsOf,
  type SourceActivity,
  streamsOf,
} from "./activity.ts";
import {
  bodyOf,
  fields,
  frame,
  optionalText,
  readContent,
  readTarget,
  text,
  type WireAbout,
  type WireAsk,
  type WireAuthor,
  type WireDoing,
  WireError,
  type WireEvent,
  type WireMessageState,
} from "./wire.ts";

/** Someone who may speak: a member of streams here. */
export interface Peer extends Member {
  /** The bridge id its bindings have (`Binding.bridge`). Default: its member id. */
  bridge?: string;
}

/** The asks in the record, for peers: the kit's `servedAsks`. */
export interface ServedAsks {
  /** The ask an entry is, as it goes to `peer` in a stream with these members; undefined: it is none. */
  of(
    entry: Entry,
    peer: Member,
    members: readonly Member[],
  ): WireAsk | undefined;
  /** The text of a reply that chooses `option`; undefined: there is no such option. */
  reply(entry: Entry, option: string): string | undefined;
  /** Whether an answer still counts: nobody gave one, and it was not closed. */
  open(entry: Entry): Promise<boolean>;
}

export interface ServeBridgeOptions {
  inbox: Inbox;
  /** Who is on this side, to peers: usually the agent the inbox is for. */
  self: Member;
  /** Whose token this is; null: nobody's. Asked again while an event stream is open, so a token taken back ends it. */
  peer: (token: string) => Peer | null | Promise<Peer | null>;
  /**
   * A peer starts a conversation with `to`: the stream for it, or null when
   * there is nobody by that name for it. The peer is made a member, and its
   * new chat bound. Without this, peers cannot start conversations here.
   */
  open?: (
    from: Peer,
    to: string,
    options: { title?: string; chat: string },
  ) => Stream | null | Promise<Stream | null>;
  /**
   * What a peer may see of what the agents followed (`ServedBridge.follow`)
   * are doing in its chats: all, nothing, or some parts. Asked again now and
   * then while an event stream is open. Where it throws, nothing is shown
   * until it answers again (`onError` hears of it once). Default: nothing.
   */
  activity?:
    | ActivityShare
    | ((peer: Peer) => ActivityShare | Promise<ActivityShare>);
  /** Asks go to peers as data too, and can be answered by option. Default: as their text only. */
  asks?: ServedAsks;
  /** Quick replies an entry offers. Default: `data.actions` of its body, as a peer's come in. */
  actions?: (entry: Entry) => OutAction[] | undefined;
  /** The path everything is under, "" for none. */
  base?: string;
  /** Default: bridgesDefaults.protocolServer. */
  limits?: { maxChars?: number; maxAttachments?: number };
  /** Default: bridgesDefaults.protocolServer.heartbeatMs. */
  heartbeatMs?: number;
  /** Default: bridgesDefaults.protocolServer.everyMs. */
  everyMs?: number;
  /** A request or an event stream failed for a reason that is not the peer's. */
  onError?: (error: unknown) => void;
}

export interface ServedBridge {
  /** Answers a request of the protocol; anything else gets 404. */
  fetch(request: Request): Promise<Response>;
  /** Tell the stream's peers that connect now how this side is doing. Live only. */
  status(stream: string, state: BridgeState): Promise<void>;
  /**
   * Tell peers what this agent is doing in their chats, and the agents it
   * spawns in theirs, as far as `activity` lets them see it. It is told of
   * streams the agent is a member of too. Returns how to stop; `close` does too.
   */
  follow(agent: ActivitySource): () => void;
  /**
   * The peer as a bridge of this inbox, for a host that starts
   * conversations with it or syncs all its bridges alike. Sending is
   * leaving it in the record: the peer gets it from its event stream.
   */
  bridge(peer: Peer): Bridge;
  /** End the event streams, and follow no agent any more. */
  close(): void;
}

/** A refusal, as the answer says it. */
class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Longest id a peer may give a message. */
const MAX_KEY = 512;

/** Who a peer is was settled by its token. */
const KNOWN = { identified: true };

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });

const bridgeOf = (p: Peer) => p.bridge ?? p.id;

const memberOf = (p: Member): Member => ({
  id: p.id,
  kind: p.kind,
  ...(p.name === undefined ? {} : { name: p.name }),
});

const targetOf = (b: Binding): BridgeTarget => ({
  chat: b.chat,
  ...(b.thread === undefined ? {} : { thread: b.thread }),
});

/** By a chat and who it is said of. */
const chatKey = (t: BridgeTarget, who: string) =>
  JSON.stringify([t.chat, t.thread ?? null, who]);

const isMember = (st: Stream, p: Peer) => st.members.some((m) => m.id === p.id);

/** The quick replies in an entry's `data.actions`, where a peer's come in. */
function dataActions(entry: Entry): OutAction[] | undefined {
  const all = entry.body.data?.actions;
  return Array.isArray(all) ? (all as OutAction[]) : undefined;
}

export function serveBridge(options: ServeBridgeOptions): ServedBridge {
  const { inbox, self } = options;
  const defaults = bridgesDefaults.protocolServer;
  const maxChars = options.limits?.maxChars ?? defaults.maxChars;
  const maxAttachments =
    options.limits?.maxAttachments ?? defaults.maxAttachments;
  const heartbeatMs = options.heartbeatMs ?? defaults.heartbeatMs;
  const everyMs = options.everyMs ?? defaults.everyMs;
  const base = (options.base ?? "").replace(/\/+$/, "");
  const actionsOf = options.actions ?? dataActions;
  const connections = new Set<{
    peer: Peer;
    say(e: WireEvent): void;
    /** What a followed agent does changed. */
    stir(): void;
    end(): void;
  }>();
  const agents = follower(() => {
    for (const c of connections) c.stir();
  });
  const { activity: share = false, asks } = options;
  /** Peers `activity` failed for when it was last asked. */
  const unsure = new Set<string>();
  /** What a peer may see. It is never why something else fails. */
  async function partsFor(peer: Peer): Promise<ReadonlySet<ActivityPart>> {
    if (typeof share !== "function") return partsOf(share);
    const id = bridgeOf(peer);
    try {
      const parts = partsOf(await share(peer));
      unsure.delete(id);
      return parts;
    } catch (e) {
      if (!unsure.has(id)) options.onError?.(e);
      unsure.add(id);
      return partsOf(false);
    }
  }
  /** Whether it may be told something: a peer hears this once, so not knowing is no "no". */
  const mayTell = async (peer: Peer) =>
    (await partsFor(peer)).size > 0 || unsure.has(bridgeOf(peer));

  const about = async (peer: Peer): Promise<WireAbout> => ({
    protocol: 1,
    ...memberOf(self),
    limits: { maxChars, attachments: maxAttachments > 0 },
    can: {
      edit: true,
      retract: true,
      read: true,
      open: options.open !== undefined,
      events: true,
      ...((await mayTell(peer)) ? { activity: true } : {}),
      ...(asks ? { asks: true } : {}),
    },
  });

  // ------------------------------------------------------------ requests

  const tokenOf = (request: Request) =>
    /^Bearer +(\S+) *$/i.exec(request.headers.get("authorization") ?? "")?.[1];

  async function bodyFields(request: Request) {
    let v: unknown;
    try {
      v = await request.json();
    } catch {
      throw new WireError("the body is not JSON");
    }
    return fields(v, "body");
  }

  function content(o: Record<string, unknown>) {
    const said = readContent(o);
    if (said.text.length > maxChars)
      throw new Refusal(413, "too_long", `at most ${maxChars} characters`);
    if ((said.attachments?.length ?? 0) > maxAttachments)
      throw new Refusal(413, "too_many", `at most ${maxAttachments} files`);
    return said;
  }

  /** The stream at the peer's chat, which it must be a member of; null: none yet. */
  async function streamAt(peer: Peer, target: BridgeTarget) {
    const id = await inbox.bound({ bridge: bridgeOf(peer), ...target });
    const st = id === null ? null : await inbox.stream(id);
    if (st && !isMember(st, peer))
      throw new Refusal(403, "not_member", "not a member of this chat");
    return st;
  }

  /** The peer's own message with this id. */
  async function own(peer: Peer, target: BridgeTarget, id: string) {
    const st = await streamAt(peer, target);
    const entry = await inbox.find({
      bridge: bridgeOf(peer),
      chat: target.chat,
      externalId: id,
    });
    if (!st || entry?.stream !== st.id || entry.kind !== "message")
      throw new Refusal(404, "not_found", "no such message in this chat");
    if (entry.author.id !== peer.id)
      throw new Refusal(403, "not_yours", "only its sender changes a message");
    const now = await inbox.get(entry.id);
    if (!now) throw new Refusal(404, "not_found", "no such message");
    return now;
  }

  async function change(
    peer: Peer,
    target: BridgeTarget,
    id: string,
    kind: "edit" | "retract",
    body: Entry["body"],
  ) {
    await inbox.ingest(
      {
        bridge: bridgeOf(peer),
        ...target,
        externalId: `${kind}:${crypto.randomUUID()}`,
        author: memberOf(peer),
        kind,
        target: id,
        body,
      },
      KNOWN,
    );
    return new Response(null, { status: 204 });
  }

  async function send(peer: Peer, request: Request) {
    const o = await bodyFields(request);
    const target = readTarget(o);
    const key = keyOf(o);
    const said = content(o);
    const replyTo = optionalText(o, "replyTo");
    await streamAt(peer, target);
    return write(peer, target, key, bodyOf(said), replyTo);
  }

  function keyOf(o: Record<string, unknown>) {
    const key = text(o, "key");
    if (key.length > MAX_KEY)
      throw new WireError(`key: at most ${MAX_KEY} characters`);
    return key;
  }

  /** A message of the peer's, once per key. */
  async function write(
    peer: Peer,
    target: BridgeTarget,
    key: string,
    body: Entry["body"],
    replyTo?: string,
  ) {
    const r = await inbox.ingest(
      {
        bridge: bridgeOf(peer),
        ...target,
        externalId: key,
        author: memberOf(peer),
        body,
        ...(replyTo === undefined ? {} : { replyTo }),
      },
      KNOWN,
    );
    if (r.status === "ignored")
      throw new Refusal(404, "no_chat", "no such chat");
    if (r.status === "duplicate" && (r.entry?.author.id !== peer.id || !r.same))
      throw new Refusal(409, "conflict", "the key is another message's");
    return json({ externalId: key });
  }

  async function edit(peer: Peer, id: string, request: Request) {
    const o = await bodyFields(request);
    const target = readTarget(o);
    const said = content(o);
    const now = await own(peer, target, id);
    if (now.retracted)
      throw new Refusal(409, "retracted", "the message was taken back");
    // What it says already changes nothing: a repeated edit is one edit.
    const same = (a: unknown, b: unknown) =>
      JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
    if (
      !now.wiped &&
      said.text === now.text &&
      (!said.attachments || same(said.attachments, now.attachments)) &&
      (!said.actions || same(said.actions, now.data?.actions))
    )
      return new Response(null, { status: 204 });
    return change(peer, target, id, "edit", bodyOf(said));
  }

  async function retract(peer: Peer, id: string, url: URL) {
    const target = readTarget(Object.fromEntries(url.searchParams));
    const now = await own(peer, target, id);
    if (now.retracted) return new Response(null, { status: 204 });
    return change(peer, target, id, "retract", { text: "" });
  }

  /** The peer read up to a message: its `seen` moves there. */
  async function read(peer: Peer, id: string, request: Request) {
    const target = readTarget(await bodyFields(request));
    const st = await streamAt(peer, target);
    const entry = await inbox.find({
      bridge: bridgeOf(peer),
      chat: target.chat,
      externalId: id,
    });
    if (!st || entry?.stream !== st.id)
      throw new Refusal(404, "not_found", "no such message in this chat");
    await inbox.seen(peer.id, st.id, entry.seq);
    return new Response(null, { status: 204 });
  }

  /** The peer chooses an option of an ask: its message, in reply to it. */
  async function choose(peer: Peer, id: string, request: Request) {
    if (!asks)
      throw new Refusal(404, "unsupported", "no asks are answered here");
    const o = await bodyFields(request);
    const target = readTarget(o);
    const key = keyOf(o);
    const option = text(o, "option");
    const st = await streamAt(peer, target);
    const at = { bridge: bridgeOf(peer), chat: target.chat };
    const entry = await inbox.find({ ...at, externalId: id });
    const ask =
      st && entry?.stream === st.id
        ? asks.of(entry, memberOf(peer), st.members)
        : undefined;
    if (!entry || !ask)
      throw new Refusal(404, "not_found", "no such ask in this chat");
    if (!ask.mayAnswer)
      throw new Refusal(403, "not_yours", "someone else is to answer it");
    const said = asks.reply(entry, option);
    if (said === undefined) throw new WireError("option: not one of the ask's");
    const before = await inbox.find({ ...at, externalId: key });
    if (before && before.replyTo !== entry.seq)
      throw new Refusal(409, "conflict", "the key is another message's");
    // Sent again, it is the answer it was.
    if (!before && !(await asks.open(entry)))
      throw new Refusal(409, "over", "it needs no answer any more");
    return write(peer, target, key, { text: said }, id);
  }

  async function openChat(peer: Peer, request: Request) {
    if (!options.open)
      throw new Refusal(404, "unsupported", "no chats are started here");
    const o = await bodyFields(request);
    const to = text(o, "peer");
    const title = optionalText(o, "title");
    const chat = crypto.randomUUID();
    const st = await options.open(peer, to, {
      chat,
      ...(title === undefined ? {} : { title }),
    });
    if (!st) throw new Refusal(404, "no_peer", "nobody here by that name");
    await inbox.saveStream({
      ...st,
      members: isMember(st, peer)
        ? st.members
        : [...st.members, memberOf(peer)],
      bindings: [...st.bindings, { bridge: bridgeOf(peer), chat }],
    });
    return json({ chat }, 201);
  }

  // -------------------------------------------------------------- events

  /** The peer as a bridge: a message's id is its key, and what is in the record is on its way. */
  function bridge(peer: Peer): Bridge {
    return {
      id: bridgeOf(peer),
      limits: { maxChars: Number.MAX_SAFE_INTEGER },
      send: async (_target, _part, { key }) => ({ externalId: key }),
      edit: async () => undefined,
      retract: async () => undefined,
      open: async () => ({ chat: crypto.randomUUID() }),
    };
  }

  /** The peer's chats a stream is in. */
  const chatsOf = (st: Stream, peer: Peer) =>
    st.bindings.filter((b) => b.bridge === bridgeOf(peer));

  /** The id the peer knows an entry by in a chat. */
  async function wireId(peer: Peer, chat: string, stream: string, seq: number) {
    return (await inbox.refs(stream, seq)).find(
      (r) => r.bridge === bridgeOf(peer) && r.chat === chat,
    )?.externalId;
  }

  /** What an entry is to the peer: nothing, or an event in each of its chats. */
  async function eventsOf(e: Entry, peer: Peer): Promise<WireEvent[]> {
    // Wiped: there is nothing left to say, and its place is passed.
    if (e.author.id === peer.id || e.wiped) return [];
    const st = await inbox.stream(e.stream);
    if (!st || !isMember(st, peer)) return [];
    const out: WireEvent[] = [];
    for (const b of chatsOf(st, peer)) {
      // An edit or a retraction is known by the message it changes.
      const id = await wireId(peer, b.chat, e.stream, e.target ?? e.seq);
      if (id === undefined) continue;
      // The peer's own messages are its to change.
      if (e.target !== undefined) {
        const at = { bridge: b.bridge, chat: b.chat, externalId: id };
        if ((await inbox.find(at))?.author.id === peer.id) continue;
      }
      const base = {
        ...targetOf(b),
        id,
        author: memberOf(e.author) as WireAuthor,
        at: e.at,
      };
      if (e.kind === "retract") {
        out.push({ type: "retract", ...base });
        continue;
      }
      const actions = actionsOf(e);
      const ask = asks?.of(e, memberOf(peer), st.members);
      const said = {
        ...base,
        text: e.body.text,
        ...(e.body.attachments ? { attachments: e.body.attachments } : {}),
        ...(actions ? { actions } : {}),
        ...(ask ? { ask } : {}),
      };
      if (e.kind === "edit") {
        out.push({ type: "edit", ...said });
        continue;
      }
      const replyTo =
        e.replyTo === undefined
          ? undefined
          : await wireId(peer, b.chat, e.stream, e.replyTo);
      out.push({
        type: "message",
        ...said,
        ...(replyTo === undefined ? {} : { replyTo }),
      });
    }
    return out;
  }

  function events(peer: Peer, token: string, after: number): Response {
    const encoder = new TextEncoder();
    const outgoing = bridge(peer);
    let controller: ReadableStreamDefaultController<Uint8Array>;
    let ended = false;
    /** Wakes the loops, and the writes waiting for the reader. */
    let wake = () => {};
    let wakeActivity = () => {};
    const waiting = new Set<() => void>();
    const drained = () => {
      for (const go of waiting) go();
      waiting.clear();
    };
    /** Something changed since the loop last looked: in the record, or in what an agent does. */
    let again = true;
    let stirred = true;
    const stir = () => {
      stirred = true;
      wakeActivity();
    };
    const nudge = () => {
      again = true;
      wake();
      stir();
    };
    const end = () => {
      if (ended) return;
      ended = true;
      connections.delete(connection);
      off();
      clearInterval(beat);
      clearInterval(tick);
      wake();
      wakeActivity();
      drained();
      try {
        controller.close();
      } catch {
        // The reader went first.
      }
    };
    const put = (s: string) => {
      if (!ended) controller.enqueue(encoder.encode(s));
    };
    const write = async (s: string) => {
      put(s);
      while (!ended && (controller.desiredSize ?? 0) <= 0)
        await new Promise<void>((ok) => {
          waiting.add(ok);
        });
    };
    const connection = {
      peer,
      say: (e: WireEvent) => put(frame({ data: JSON.stringify(e) })),
      stir,
      end,
    };

    /** Streams whose readers may have moved; null: look at all of the peer's. */
    let moved: Set<string> | null = null;
    /** The last receipt given, by chat and reader. */
    const told = new Map<string, string>();
    /** Streams where the peer's messages may be under way, or stand elsewhere now; null: any. */
    let touched: Set<string> | null = null;
    /** What was last said of each agent in each chat. */
    const doing = new Map<
      string,
      { stream: string; at: BridgeTarget; by: WireAuthor; said: string }
    >();
    let cursor = after;

    async function catchUp() {
      while (!ended) {
        const page = await inbox.changes({
          after: cursor,
          limit: defaults.page,
        });
        if (page.entries.length === 0) return;
        // Now everything in the page that goes to the peer has its id there.
        while ((await inbox.sync([outgoing])).sent > 0);
        let passed = false;
        for (const e of page.entries) {
          if (ended) return;
          const all = await eventsOf(e, peer);
          for (const [i, said] of all.entries())
            await write(
              frame({
                // Only with the last is the entry behind the peer.
                ...(i === all.length - 1 ? { id: String(e.rev) } : {}),
                data: JSON.stringify(said),
              }),
            );
          passed = all.length === 0;
          cursor = e.rev;
        }
        if (passed) await write(frame({ id: String(cursor) }));
      }
    }

    async function receipts() {
      const look = moved;
      moved = new Set();
      for (const st of await inbox.streams(peer.id)) {
        if (look && !look.has(st.id)) continue;
        const chats = chatsOf(st, peer);
        if (chats.length === 0) continue;
        for (const m of st.members) {
          if (m.id === peer.id) continue;
          const { seen } = await inbox.cursor(m.id, st.id);
          for (const b of chats) {
            const id = await lastKnown(st.id, b.chat, seen);
            const key = chatKey(targetOf(b), m.id);
            if (id === undefined || told.get(key) === id) continue;
            told.set(key, id);
            await write(
              frame({
                data: JSON.stringify({
                  type: "read",
                  ...targetOf(b),
                  id,
                  by: memberOf(m),
                } satisfies WireEvent),
              }),
            );
          }
        }
      }
    }

    /**
     * What the agents followed are doing in the peer's chats, where that is
     * not what was said last. Said once for each chat and agent when the
     * peer connects, also when it is nothing.
     */
    async function activities() {
      const look = touched;
      touched = new Set();
      const parts = await partsFor(peer);
      const now = parts.size > 0 ? agents.now() : [];
      const ids = look && new Set([...look, ...now.flatMap(streamsOf)]);
      if (ids)
        for (const d of doing.values()) if (d.said !== "{}") ids.add(d.stream);
      const here =
        now.length === 0
          ? []
          : ids
            ? await Promise.all([...ids].map((id) => inbox.stream(id)))
            : await inbox.streams(peer.id);
      const kept = new Set<string>();
      for (const st of here) {
        if (!st || !isMember(st, peer)) continue;
        for (const b of chatsOf(st, peer))
          for (const a of now) {
            const m = st.members.find((x) => x.id === a.agent);
            if (!m || m.id === peer.id) continue;
            const at = targetOf(b);
            const by = memberOf(m) as WireAuthor;
            const is = agents.doing(a, st.id, parts);
            if (parts.has("messages")) {
              const messages = await underWay(a, st, b.chat);
              if (messages.length > 0) is.messages = messages;
            }
            const key = chatKey(at, m.id);
            kept.add(key);
            const said = JSON.stringify(is);
            if (doing.get(key)?.said === said) continue;
            doing.set(key, { stream: st.id, at, by, said });
            await tell({ type: "activity", ...at, by, ...is });
          }
      }
      // Those not here any more (closed, not followed, not shown) do nothing.
      for (const [key, d] of [...doing]) {
        // One that was not looked at stands as it was said.
        if (kept.has(key) || (ids && !ids.has(d.stream))) continue;
        doing.delete(key);
        if (d.said !== "{}")
          await tell({ type: "activity", ...d.at, by: d.by });
      }
    }

    const tell = (e: WireEvent) => write(frame({ data: JSON.stringify(e) }));

    /** The peer's messages that `a` was not given yet, or has in its turn. */
    async function underWay(a: SourceActivity, st: StreamState, chat: string) {
      const { seen, told } = await inbox.cursor(a.agent, st.id);
      const out: NonNullable<WireDoing["messages"]> = [];
      const look = async (
        before: number,
        state: (seq: number) => WireMessageState | undefined,
      ) => {
        for (const e of await inbox.history(st.id, {
          before,
          limit: defaults.messages,
        })) {
          if (e.author.id !== peer.id || e.kind !== "message" || e.retracted)
            continue;
          const is = state(e.seq);
          const id = is && (await wireId(peer, chat, st.id, e.seq));
          if (is && id !== undefined) out.push({ id: id as string, state: is });
        }
      };
      const read = a.turn?.read?.find((r) => r.stream === st.id);
      if (read)
        await look(Math.min(read.to, seen) + 1, (seq) =>
          agents.given(a, st.id, seq),
        );
      await look(st.seq + 1, (seq) =>
        seq <= seen ? undefined : seq <= told ? "told" : "unread",
      );
      return out;
    }

    /** The peer's id of the last message at or before `seen`. */
    async function lastKnown(stream: string, chat: string, seen: number) {
      const from = Math.max(0, seen - defaults.readScan);
      for (let seq = seen; seq > from; seq--) {
        const id = await wireId(peer, chat, stream, seq);
        // An edit's own id is not one the peer gave or was given.
        if (id !== undefined && !/^(edit|retract):/.test(id)) return id;
      }
      return undefined;
    }

    const off = inbox.on((e) => {
      if (e.kind === "appended") {
        touched?.add(e.entry.stream);
        nudge();
      } else if (e.kind === "seen") {
        moved?.add(e.stream);
        touched?.add(e.stream);
        nudge();
      }
    });
    const beat = setInterval(() => put(": \n\n"), heartbeatMs);
    const tick = setInterval(() => {
      moved = null;
      touched = null;
      nudge();
    }, everyMs);

    async function run() {
      while (!ended) {
        const all = moved === null;
        again = false;
        // A token taken back ends what it opened.
        if (all && (await options.peer(token))?.id !== peer.id) break;
        await catchUp();
        await receipts();
        if (again || ended) continue;
        await new Promise<void>((ok) => {
          wake = ok;
        });
      }
    }

    /** Beside the other: what is said of an agent neither holds up a message nor ends the stream. */
    async function runActivity() {
      while (!ended) {
        stirred = false;
        try {
          await activities();
        } catch (e) {
          // All of it is looked at again, at the next change or in a while.
          touched = null;
          if (!ended) options.onError?.(e);
        }
        if (stirred || ended) continue;
        await new Promise<void>((ok) => {
          wakeActivity = ok;
        });
      }
    }

    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        connections.add(connection);
        // Said at once, so the other side knows it is connected.
        put(": \n\n");
        run()
          .catch((e) => options.onError?.(e))
          .finally(end);
        if (share !== false) void runActivity();
      },
      pull: () => drained(),
      cancel: end,
    });
    return new Response(body, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no",
      },
    });
  }

  async function answer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (base && !url.pathname.startsWith(`${base}/`))
      throw new Refusal(404, "not_found", "nothing here");
    const path = url.pathname.slice(base.length);
    const token = tokenOf(request);
    const peer = token === undefined ? null : await options.peer(token);
    if (token === undefined || !peer)
      throw new Refusal(401, "unauthorized", "a known bearer is needed");
    const [, one, last] =
      /^\/messages\/([^/]+)(\/read|\/answer)?$/.exec(path) ?? [];
    if (one !== undefined) {
      let id: string;
      try {
        id = decodeURIComponent(one);
      } catch {
        throw new WireError("the id is not well encoded");
      }
      if (last) {
        if (request.method === "POST")
          return last === "/read"
            ? read(peer, id, request)
            : choose(peer, id, request);
      } else if (request.method === "PATCH") return edit(peer, id, request);
      else if (request.method === "DELETE") return retract(peer, id, url);
    }
    switch (`${request.method} ${path}`) {
      case "GET /bridge":
        return json(await about(peer));
      case "POST /messages":
        return send(peer, request);
      case "POST /chats":
        return openChat(peer, request);
      case "GET /events": {
        // A browser's own event source says where it was in a header.
        const from =
          request.headers.get("last-event-id") ??
          url.searchParams.get("after") ??
          "0";
        if (!/^\d+$/.test(from)) throw new WireError("after: not a cursor");
        // Past the end: the record is not the one it was; start over.
        const after = Number(from);
        return events(peer, token, after > (await inbox.head()) ? 0 : after);
      }
      default:
        throw new Refusal(404, "not_found", "nothing here");
    }
  }

  return {
    async fetch(request) {
      try {
        return await answer(request);
      } catch (e) {
        const [status, code, why] =
          e instanceof Refusal
            ? [e.status, e.code, e.message]
            : e instanceof WireError
              ? [400, "invalid", e.message]
              : e instanceof InboxError && e.code === "denied"
                ? [403, "denied", e.message]
                : [500, "internal", "it failed here"];
        if (status === 500) options.onError?.(e);
        return json({ error: code, message: why }, status as number);
      }
    },

    async status(stream, state) {
      const st = await inbox.stream(stream);
      if (!st) return;
      for (const c of connections)
        if (isMember(st, c.peer))
          for (const b of chatsOf(st, c.peer))
            c.say({ type: "status", ...targetOf(b), state });
    },

    follow: agents.follow,

    bridge,

    close() {
      for (const c of [...connections]) c.end();
      agents.close();
    },
  };
}
