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
  type WireAuthor,
  type WireEdit,
  type WireError,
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
  /** An event that made no sense was passed over. */
  onError?: (error: unknown) => void;
}

/** Before the ids of what we sent. */
const OURS = "out:";
/** The key of our place in the other side's events. */
const PLACE = "after";

/** The bridge to what is served at `url`. Asks it what it can do first, unless `about` is given. */
export async function protocolBridge(
  options: ProtocolBridgeOptions,
): Promise<Bridge> {
  const doFetch: Fetch = options.fetch ?? ((r) => fetch(r));
  const url = options.url.replace(/\/+$/, "");
  const { timeoutMs, silenceMs } = {
    ...bridgesDefaults.protocolClient,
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

  const who = (a: WireAuthor): Member =>
    a.id === about.id
      ? member
      : {
          id: `${member.id}/${a.id}`,
          kind: kindOf(a),
          ...(a.name === undefined ? {} : { name: a.name }),
        };

  const messagePath = (id: string) => `/messages/${encodeURIComponent(id)}`;

  async function retractOne(target: BridgeTarget, id: string) {
    const at = new URLSearchParams({ chat: target.chat });
    if (target.thread !== undefined) at.set("thread", target.thread);
    await call("DELETE", `${messagePath(id)}?${at}`);
  }

  /** What an event says, to the port. Throws only when the inbox cannot take it. */
  async function take(port: BridgePort, e: WireEvent, cursor?: string) {
    const target: BridgeTarget = {
      chat: e.chat,
      ...(e.thread === undefined ? {} : { thread: e.thread }),
    };
    switch (e.type) {
      case "read":
        return port.read(target, e.id, who(e.by).id);
      case "status":
        return port.status(target, e.state);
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
        if (e.type !== "retract") input.body = bodyOf(e);
        if (e.type !== "message") input.target = e.id;
        else if (e.replyTo !== undefined) input.replyTo = e.replyTo;
        await port.ingest(input);
      }
    }
  }

  async function onFrame(port: BridgePort, f: Frame) {
    if (f.data !== undefined) {
      let e: WireEvent | null = null;
      try {
        e = readEvent(JSON.parse(f.data));
      } catch (error) {
        // Asked for again it would be the same: pass over it.
        options.onError?.(error as WireError);
      }
      if (e) await take(port, e, f.id);
    }
    if (f.id !== undefined) await port.kv.set(PLACE, f.id);
  }

  const bridge: Bridge = {
    id: options.id,
    limits: about.limits,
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
      const said = fields(await call("POST", "/messages", body), "answer");
      if (said.externalId !== id)
        throw new BridgeError("the other side keeps other ids than ours", {
          retryable: false,
        });
      return { externalId: id };
    },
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
