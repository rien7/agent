/**
 * A bridge that speaks the bridge protocol (`wire.ts`) with whoever serves
 * it: an app, a relay, another agent (`serveBridge`).
 *
 * What the other side says of itself is not taken at its word where it
 * would reach past the conversation:
 *
 * - Its members get ids under ours for it: who `GET /bridge` names is
 *   `member.id`, anyone else `<member.id>/<their id>`. So nobody there can
 *   write as someone here.
 * - It cannot edit or take back what we sent: our messages' ids are ours
 *   to choose, and are told apart by their prefix.
 */

import type { IngestInput, Member } from "@rien7/agent-inbox";
import {
  type Bridge,
  BridgeError,
  type BridgePort,
  type BridgeTarget,
  type OutPart,
} from "@rien7/agent-inbox/bridges";
import { bridgesDefaults } from "../defaults.ts";
import {
  bodyOf,
  type Frame,
  fields,
  frames,
  readAbout,
  readEvent,
  readTarget,
  type WireAbout,
  type WireAnswer,
  type WireAsk,
  type WireAuthor,
  type WireDoing,
  type WireEdit,
  WireError,
  type WireEvent,
  type WireOpen,
  type WireSend,
} from "./wire.ts";

/** A request to a response: `fetch`, or a handler in this process. */
export type Fetch = (request: Request) => Promise<Response>;

export interface ProtocolBridgeOptions {
  /** The bridge's id here (`Binding.bridge`). */
  id: string;
  /** Where the other side is served: the paths go under it. */
  url: string;
  /** Who we are to it. */
  token: string;
  /** Who the other side is here. Default: the bridge's id, and the name and kind it gives itself. */
  member?: Partial<Member>;
  /** What `GET /bridge` answers, when known already: then nothing is asked at creation. */
  about?: WireAbout;
  fetch?: Fetch;
  /** Default: bridgesDefaults.protocolClient.timeoutMs. */
  timeoutMs?: number;
  /** Default: bridgesDefaults.protocolClient.silenceMs. */
  silenceMs?: number;
  /** An event that made no sense was passed over, or a message was taken without its ask, which could not be read. */
  onError?: (error: unknown) => void;
}

/** What someone on the other side is doing about one chat. Of no fact: nothing. */
export interface PeerActivity extends BridgeTarget, WireDoing {
  /** Who, as their messages name them here. */
  by: Member;
}

/** The bridge, and what the other side says that is no message: for a host that shows it. None of it is recorded. */
export interface ProtocolBridge extends Bridge {
  /**
   * What the other side is doing now, where it is anything: as it said
   * last, and nothing while not connected. `messages` are ours, by the ids
   * they have there (`Inbox.find`). Only from a side that said it may tell
   * (`can.activity`), and bounded (`bridgesDefaults.protocolClient`).
   */
  activity(): PeerActivity[];
  /** Hears each change; `activity()` has it already. A listener that throws is ignored. */
  on(listener: (activity: PeerActivity) => void): () => void;
  /**
   * Answer an ask of theirs (its message's id) by an option's id. The answer
   * is in their record, not in ours: whoever keeps the conversation here
   * replies to the ask's entry with the option's label instead, which is the
   * same answer. Absent: the other side takes none. Rejects when it is not
   * ours to answer, or is over.
   */
  answer?(
    target: BridgeTarget,
    externalId: string,
    option: string,
    options: { key: string },
  ): Promise<{ externalId: string }>;
}

/** The ask a message of the other side's is (`data.peerAsk`), as it is now; undefined: it is none. */
export const peerAskOf = (e: {
  data?: Record<string, unknown>;
}): WireAsk | undefined => e.data?.peerAsk as WireAsk | undefined;

/** Before the ids of what we sent. */
const OURS = "out:";
/** The key of our place in the other side's events. */
const PLACE = "after";

/** The bridge to what is served at `url`. Asks it what it can do first, unless `about` is given. */
export async function protocolBridge(
  options: ProtocolBridgeOptions,
): Promise<ProtocolBridge> {
  const doFetch: Fetch = options.fetch ?? ((r) => fetch(r));
  const url = options.url.replace(/\/+$/, "");
  const limits = bridgesDefaults.protocolClient;
  const { timeoutMs, silenceMs } = {
    ...limits,
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
    ...(options.silenceMs === undefined
      ? {}
      : { silenceMs: options.silenceMs }),
  };

  const request = (
    method: string,
    path: string,
    signal: AbortSignal,
    body?: unknown,
  ) =>
    new Request(`${url}${path}`, {
      method,
      signal,
      headers: {
        authorization: `Bearer ${options.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  async function call(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await doFetch(request(method, path, ctrl.signal, body));
      if (!res.ok) throw await failure(res);
      const said = await res.text();
      return said === "" ? undefined : JSON.parse(said);
    } catch (e) {
      if (e instanceof BridgeError) throw e;
      throw new BridgeError(
        ctrl.signal.aborted
          ? `${method} ${path.split("?")[0]} took longer than ${timeoutMs} ms`
          : message(e),
        { retryable: true },
      );
    } finally {
      clearTimeout(timer);
    }
  }

  const about = options.about ?? readAbout(await call("GET", "/bridge"));
  const member: Member = {
    id: options.member?.id ?? options.id,
    kind: options.member?.kind ?? kindOf(about),
  };
  const name = options.member?.name ?? about.name;
  if (name !== undefined) member.name = name;

  const memberId = (id: string) =>
    id === about.id ? member.id : `${member.id}/${id}`;
  const who = (a: WireAuthor): Member =>
    a.id === about.id
      ? member
      : {
          id: memberId(a.id),
          kind: kindOf(a),
          ...(a.name === undefined ? {} : { name: a.name }),
        };

  /** What was last said of each in each chat, where it is anything. */
  const doing = new Map<string, PeerActivity>();
  const listeners = new Set<(a: PeerActivity) => void>();

  /** Whether there is room for one more agent in this chat, or one more chat. */
  function room({ chat, thread }: BridgeTarget): boolean {
    const chats = new Set<string>();
    let here = 0;
    for (const d of doing.values()) {
      chats.add(JSON.stringify([d.chat, d.thread ?? null]));
      if (d.chat === chat && d.thread === thread) here++;
    }
    return here > 0
      ? here < limits.activityAgents
      : chats.size < limits.activityChats;
  }

  /**
   * Whether the chat is bound here is not looked at: a bridge's port does
   * not tell, and a chat may be bound only once something comes in it. What
   * is kept is bounded instead.
   */
  function does({ chat, thread, by, ...said }: PeerActivity) {
    const key = JSON.stringify([chat, thread ?? null, by.id]);
    const n = limits.activityItems;
    const facts: WireDoing = {
      ...said,
      ...(said.calls ? { calls: said.calls.slice(0, n) } : {}),
      ...(said.approvals ? { approvals: said.approvals.slice(0, n) } : {}),
      ...(said.work ? { work: said.work.slice(0, n) } : {}),
      ...(said.messages ? { messages: said.messages.slice(-n) } : {}),
    };
    const a: PeerActivity = {
      chat,
      ...(thread === undefined ? {} : { thread }),
      by,
      ...facts,
    };
    if (Object.keys(facts).length > 0) {
      if (!doing.has(key) && !room(a)) return;
      doing.set(key, a);
    }
    // Nothing, and that was known.
    else if (!doing.delete(key)) return;
    for (const l of [...listeners])
      try {
        l(structuredClone(a));
      } catch {
        // A listener does not change what happens.
      }
  }

  const messagePath = (id: string) => `/messages/${encodeURIComponent(id)}`;

  async function retractOne(target: BridgeTarget, id: string) {
    const at = new URLSearchParams({ chat: target.chat });
    if (target.thread !== undefined) at.set("thread", target.thread);
    await call("DELETE", `${messagePath(id)}?${at}`);
  }

  /** What an event says, to the port. Throws only when the inbox cannot take it. */
  async function take(
    port: BridgePort,
    e: WireEvent,
    cursor?: string,
    /** It has an ask that could not be read. */
    askLost = false,
  ) {
    const target: BridgeTarget = {
      chat: e.chat,
      ...(e.thread === undefined ? {} : { thread: e.thread }),
    };
    switch (e.type) {
      case "read":
        return port.read(target, e.id, who(e.by).id);
      case "status":
        return port.status(target, e.state);
      case "activity": {
        if (!about.can.activity) return;
        const { type: _, by, ...rest } = e;
        return does({ ...rest, by: who(by) });
      }
      default: {
        // Not theirs to say, change or take back.
        if (e.id.startsWith(OURS)) return;
        const input: Omit<IngestInput, "bridge"> = {
          ...target,
          externalId: e.type === "message" ? e.id : `${e.type}:${cursor}`,
          author: who(e.author),
          kind: e.type,
          body: { text: "" },
        };
        const at = Date.parse(e.at);
        // Written there, but not later than now: their clock is not ours.
        if (!Number.isNaN(at))
          input.at = new Date(Math.min(at, Date.now())).toISOString();
        if (e.type !== "retract")
          input.body = bodyOf(
            e.ask?.who
              ? { ...e, ask: { ...e.ask, who: e.ask.who.map(memberId) } }
              : e,
          );
        // What the ask was is not what it is now, and that is not known.
        if (e.type === "edit" && askLost) input.body.data ??= {};
        if (e.type !== "message") input.target = e.id;
        else if (e.replyTo !== undefined) input.replyTo = e.replyTo;
        await port.ingest(input);
      }
    }
  }

  async function onFrame(port: BridgePort, f: Frame) {
    if (f.data !== undefined) {
      let e: WireEvent | null = null;
      let askLost = false;
      try {
        const said = JSON.parse(f.data);
        e = readEvent(said);
        askLost =
          (e?.type === "message" || e?.type === "edit") &&
          (said.ask ?? undefined) !== undefined &&
          e.ask === undefined;
        if (askLost)
          options.onError?.(new WireError("an ask that cannot be read here"));
      } catch (error) {
        // Asked for again it would be the same: pass over it.
        options.onError?.(error as WireError);
      }
      if (e) await take(port, e, f.id, askLost);
    }
    if (f.id !== undefined) await port.kv.set(PLACE, f.id);
  }

  /** The id is ours to choose; another would let the other side answer for it. */
  function kept(answer: unknown, id: string) {
    if (fields(answer, "answer").externalId !== id)
      throw new BridgeError("the other side keeps other ids than ours", {
        retryable: false,
      });
    return { externalId: id };
  }

  const bridge: ProtocolBridge = {
    id: options.id,
    limits: about.limits,
    activity: () => structuredClone([...doing.values()]),
    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async send(target, part, { key }) {
      const id = `${OURS}${key}`;
      const body: WireSend = {
        ...target,
        key: id,
        text: part.text,
        ...(part.attachments?.length && about.limits.attachments
          ? { attachments: part.attachments }
          : {}),
        ...(part.actions?.length ? { actions: part.actions } : {}),
        ...(part.replyTo === undefined ? {} : { replyTo: part.replyTo }),
      };
      return kept(await call("POST", "/messages", body), id);
    },
  };
  if (about.can.asks)
    bridge.answer = async (target, ask, option, { key }) => {
      const id = `${OURS}${key}`;
      const body: WireAnswer = { ...target, key: id, option };
      return kept(await call("POST", `${messagePath(ask)}/answer`, body), id);
    };
  if (about.can.edit)
    bridge.edit = async (target, ids, parts) => {
      const last = ids.length - 1;
      for (const [i, id] of ids.entries()) {
        const part = parts[i];
        if (!part) {
          // Fewer parts than there were messages: the rest go, where they can.
          if (about.can.retract) await retractOne(target, id);
          else await call("PATCH", messagePath(id), { ...target, text: "" });
          continue;
        }
        // More parts than messages: the last says the rest (refused if too long).
        const said: OutPart[] = i === last ? parts.slice(i) : [part];
        const body: WireEdit = {
          ...target,
          text: said.map((p) => p.text).join("\n\n"),
          ...(part.actions ? { actions: part.actions } : {}),
        };
        await call("PATCH", messagePath(id), body);
      }
    };
  if (about.can.retract)
    bridge.retract = async (target, ids) => {
      for (const id of ids) await retractOne(target, id);
    };
  if (about.can.read)
    bridge.read = async (target, id) => {
      await call("POST", `${messagePath(id)}/read`, target);
    };
  if (about.can.open)
    bridge.open = async (peer, o = {}) => {
      const body: WireOpen = {
        peer,
        ...(o.title === undefined ? {} : { title: o.title }),
      };
      return readTarget(fields(await call("POST", "/chats", body), "chat"));
    };
  if (about.can.events)
    bridge.connect = async (port, signal) => {
      if (signal.aborted) return;
      const ctrl = new AbortController();
      let reader: { cancel(): Promise<unknown> } | null = null;
      let silent = false;
      const stop = () => {
        ctrl.abort();
        void reader?.cancel().catch(() => undefined);
      };
      signal.addEventListener("abort", stop, { once: true });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const heard = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          silent = true;
          stop();
        }, silenceMs);
      };
      try {
        const after = await port.kv.get(PLACE);
        heard();
        const res = await doFetch(
          request(
            "GET",
            `/events${after === undefined ? "" : `?after=${encodeURIComponent(String(after))}`}`,
            ctrl.signal,
          ),
        );
        if (!res.ok) throw await failure(res);
        if (!res.body) throw new Error("no event stream");
        port.link?.("connected");
        const body = res.body.getReader();
        reader = body;
        if (ctrl.signal.aborted) stop();
        const next = frames();
        const decoder = new TextDecoder();
        for (;;) {
          const { done, value } = await body.read();
          if (done) break;
          heard();
          for (const f of next(decoder.decode(value, { stream: true }))) {
            if (signal.aborted) return;
            await onFrame(port, f);
          }
        }
        throw new Error("the event stream ended");
      } catch (e) {
        if (signal.aborted) return;
        if (e instanceof BridgeError) throw e;
        throw new BridgeError(
          silent ? `nothing was heard for ${silenceMs} ms` : message(e),
          { retryable: true },
        );
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
        stop();
        // What it was doing is not known any more.
        for (const { chat, thread, by } of [...doing.values()])
          does({ chat, ...(thread === undefined ? {} : { thread }), by });
      }
    };
  return bridge;
}

/** People are people; whatever else is there is an agent to us (a system member is only ever our own). */
const kindOf = (a: { kind: Member["kind"] }): Member["kind"] =>
  a.kind === "person" ? "person" : "agent";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function failure(res: Response): Promise<BridgeError> {
  let why = `HTTP ${res.status}`;
  try {
    const said = (await res.json()) as { message?: unknown };
    if (typeof said.message === "string") why = `${why}: ${said.message}`;
  } catch {
    // No body to say more.
  }
  const after = Number(res.headers.get("retry-after") ?? Number.NaN);
  return new BridgeError(why, {
    retryable: res.status >= 500 || [408, 425, 429].includes(res.status),
    ...(after >= 0 ? { retryAfterMs: after * 1000 } : {}),
  });
}
