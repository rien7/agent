/**
 * A bot of a Feishu or Lark app as a bridge: messages come over the
 * platform's long connection (a WebSocket the app opens, so it needs no
 * address of its own), and go by its REST API.
 *
 * - The app is one's own (企业自建应用) with the bot turned on, the long
 *   connection chosen for events, and `im.message.receive_v1` subscribed.
 * - A chat is the person's `open_id` in a private chat (`ou_…`), and the
 *   group's `chat_id` (`oc_…`) in a group; a thread is a topic, by its first
 *   message. An external id is the message id, which both directions share.
 * - An author is `lark:<open_id>`. The name is asked of the contacts API,
 *   when the app may. Whom a message @s is in its `mentions` the same way,
 *   and an @ of the app's own bot is `mentionsSelf`. In a group, the bot is
 *   told every message once the app may read them all
 *   (`im:message.group_msg`), else only those that @ it. A group's name is
 *   `chatName`, when the app may read it (`im:chat:readonly`). The bot
 *   being added to a group is an event from whoever added it (`added`), with
 *   `im.chat.member.bot.added_v1` subscribed.
 * - The bot can write first to anyone the app is available to: a contact is
 *   reached by `{ chat: "<open_id>" }`.
 * - Text goes as Markdown (a post's `md`), and `@name` of someone who wrote
 *   in the chat mentions them. A message with buttons (`OutPart.actions`) is
 *   a card; pressing one is a reply with its label, from who pressed it.
 * - "Typing" is a reaction on their last message, taken away once something
 *   is sent. What they take back is taken back here.
 */

import { createHash } from "node:crypto";
import type { Attachment, IngestInput } from "@rien7/agent-inbox";
import type {
  Bridge,
  BridgeKv,
  BridgePort,
  BridgeTarget,
  OutAction,
  OutPart,
} from "@rien7/agent-inbox/bridges";
import { bridgesDefaults } from "../defaults.ts";
import { isRefusal, MessengerError, said } from "../messenger/error.ts";
import {
  type FileKind,
  type InboundFile,
  type MessengerFiles,
  openFile,
  takeFiles,
} from "../messenger/files.ts";
import {
  type Fetch,
  onceEach,
  type SessionState,
  session,
  told,
} from "../messenger/session.ts";
import {
  type ForwardedMessage,
  type MessengerText,
  messengerText,
  plainText,
  quoted,
} from "../messenger/text.ts";
import {
  type LarkAccount,
  type LarkBotAdded,
  type LarkCardAction,
  type LarkMessage,
  type LarkRead,
  type LarkRecalled,
  type LarkReceived,
  type LarkStored,
  larkApi,
  type Method,
  platform,
} from "./api.ts";
import {
  CONTROL,
  DATA,
  decodeFrame,
  encodeFrame,
  type Frame,
  header,
} from "./frame.ts";

export { bridgesDefaults } from "../defaults.ts";
export type { LarkAccount } from "./api.ts";
export { type LarkNeeds, larkNeeds, larkSetupUrl } from "./setup.ts";

export interface LarkBridgeOptions {
  /** The bridge's id here (`Binding.bridge`). Default: `lark`. */
  id?: string;
  /** The app. Null: none yet (`use` gives it one). */
  account: LarkAccount | null;
  /**
   * Whose messages are taken: `open_id`s. Everyone the app is available to
   * can write to its bot, so this has no default. `anyone`: the inbox's
   * `identify` and `route` decide; files are fetched before they are asked.
   */
  from: readonly string[] | "anyone";
  files?: MessengerFiles;
  /** Default: `messengerText`, in English. */
  text?: Partial<MessengerText>;
  /**
   * Whether text goes as Markdown, in a post (or the card of a message with
   * buttons), where `@name` of someone who wrote in the chat mentions them.
   * False: as a text message, through `format`. Default: true.
   */
  markdown?: boolean;
  /** With `markdown: false`: what is written here, as the platform shows a text message. Must not make it longer. Default: `plainText`. */
  format?: (text: string) => string;
  /** The reaction that shows a reply is being written, on their last message (`emoji_type`). Null: none. Default: bridgesDefaults.lark.typingEmoji. */
  typingEmoji?: string | null;
  /**
   * A voice message as 16 kHz 16-bit mono PCM, the only audio the platform
   * writes down (`speech_to_text`), or null. The host's: it has the decoder.
   * Absent: voice messages are not written down.
   */
  transcribe?: (audio: {
    bytes: Uint8Array;
    mediaType?: string;
  }) => Promise<Uint8Array | null>;
  /** Instead of the platform's own address, for both regions. */
  baseUrl?: string;
  fetch?: Fetch;
  /** Default: bridgesDefaults.lark.maxChars. */
  maxChars?: number;
  /** Whether authors' names are asked of the contacts API. Default: true. */
  names?: boolean;
  /** Default: bridgesDefaults.messenger.timeoutMs. */
  timeoutMs?: number;
  /** Default: bridgesDefaults.messenger.fileTimeoutMs. */
  fileTimeoutMs?: number;
  /** Default: bridgesDefaults.messenger.maxFileBytes. */
  maxFileBytes?: number;
  /** Default: bridgesDefaults.messenger.expiredPauseMs. */
  expiredPauseMs?: number;
  /** Default: bridgesDefaults.messenger.emptyPollGapMs. */
  emptyPollGapMs?: number;
  /** Until the platform says. Default: bridgesDefaults.lark.pingMs. */
  pingMs?: number;
  /** Whether the app's id and secret work has changed. */
  onSession?: (state: SessionState, problem: string | null) => void;
  /** Something went on without a part of it: a file that could not be fetched, kept, read or sent. */
  onError?: (error: unknown) => void;
}

export interface LarkBridge extends Bridge {
  readonly session: SessionState;
  /** Another app, or null for none. Takes effect at once, connected or not. */
  use(account: LarkAccount | null): void;
}

const urls = (o: { baseUrl?: string | undefined }) => ({
  feishu: o.baseUrl ?? bridgesDefaults.lark.feishuUrl,
  lark: o.baseUrl ?? bridgesDefaults.lark.larkUrl,
});

/** The app's bot, by its id and secret; rejects when the platform refuses them. For a host that is given them. */
export async function larkBot(
  account: LarkAccount,
  options: Pick<LarkBridgeOptions, "baseUrl" | "fetch" | "timeoutMs"> = {},
): Promise<{ id: string; name: string | null }> {
  const api = larkApi({
    baseUrl: urls(options),
    fetch: options.fetch ?? ((r) => fetch(r)),
    timeoutMs: options.timeoutMs ?? bridgesDefaults.messenger.timeoutMs,
    fileTimeoutMs: bridgesDefaults.messenger.fileTimeoutMs,
  });
  const got = await api.call<{
    bot?: { open_id?: string; app_name?: string };
  }>(account, "GET", "/open-apis/bot/v3/info");
  if (!got.bot?.open_id)
    throw new MessengerError(
      "refused",
      `${platform(account)} knows no bot of this app: turn it on in the app's settings`,
    );
  return { id: got.bot.open_id, name: got.bot.app_name || null };
}

/** Which messages were sent as several: the first one's id is the entry's. */
const TOGETHER = "together";
/** Longer than the platform lets a bot take one back. */
const TOGETHER_MS = 7 * 86_400_000;
/** A name is asked again after this long, also one that could not be had. */
const NAME_MS = 3_600_000;
/** Parts of an event that wait for the rest; more is given up on. */
const PARTS_MS = 10_000;
/** Cards sent: what they say and their buttons, for an edit and a press. */
const CARDS = "cards";
/** As long as the platform takes a press of a card's button. */
const CARDS_MS = 30 * 86_400_000;
/** Messages that came: where, and whose, for when they are taken back. */
const CAME = "came";
const CAME_MS = 7 * 86_400_000;
const CAME_MAX = 500;
/** The platform writes down at most this much of a voice message. */
const VOICE_MS = 60_000;

interface Dated {
  at: number;
}

/**
 * A map kept in the bridge's `kv` under `key`: what was stored and is what it
 * should be, entries younger than `ms`, the newest `max`. In memory until
 * there is storage (the bridge was connected).
 */
function keptMap<V extends Dated>(
  kv: () => BridgeKv | null,
  key: string,
  ms: number,
  valid: (v: Partial<V> | null) => boolean,
  max = Number.POSITIVE_INFINITY,
) {
  let all: Map<string, V> | null = null;
  let read = false;
  const load = async (): Promise<Map<string, V>> => {
    const store = kv();
    if (all && (read || !store)) return all;
    const kept = new Map<string, V>();
    const stored = await store?.get(key);
    if (typeof stored === "object" && stored !== null)
      for (const [k, v] of Object.entries(stored))
        if (typeof v === "object" && valid(v) && typeof v?.at === "number")
          kept.set(k, v as V);
    read = store !== null;
    all = new Map([...kept, ...(all ?? [])]);
    return all;
  };
  return {
    all: load,
    get: async (k: string) => (await load()).get(k),
    async set(k: string, v: V) {
      const m = await load();
      m.delete(k);
      m.set(k, v);
      const now = Date.now();
      for (const [x, y] of m) if (now - y.at > ms || m.size > max) m.delete(x);
      await kv()?.set(key, Object.fromEntries(m));
    },
  };
}

const strings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

interface Card extends Dated {
  chat: string;
  thread?: string;
  text: string;
  actions: OutAction[];
}

interface Came extends Dated {
  chat: string;
  thread?: string;
  author: string;
}

/** Targets that mean something outside this record. */
const outside = /^(https?:\/\/|mailto:|tel:)/i;

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

export function larkBridge(options: LarkBridgeOptions): LarkBridge {
  const id = options.id ?? "lark";
  const d = { ...bridgesDefaults.messenger, ...bridgesDefaults.lark };
  const maxChars = options.maxChars ?? d.maxChars;
  const maxFileBytes = options.maxFileBytes ?? d.maxFileBytes;
  const fileTimeoutMs = options.fileTimeoutMs ?? d.fileTimeoutMs;
  const timeoutMs = options.timeoutMs ?? d.timeoutMs;
  const text: MessengerText = { ...messengerText, ...options.text };
  const format = options.format ?? plainText;
  const { files } = options;
  const onError = told(options.onError);
  const api = larkApi({
    baseUrl: urls(options),
    fetch: options.fetch ?? ((r) => fetch(r)),
    timeoutMs,
    fileTimeoutMs,
  });
  const accepts = (user: string) =>
    options.from === "anyone" || options.from.includes(user);

  const live = session<LarkAccount>({
    account: options.account,
    expiredPauseMs: options.expiredPauseMs ?? d.expiredPauseMs,
    emptyPollGapMs: options.emptyPollGapMs ?? d.emptyPollGapMs,
    onSession: options.onSession,
    poll,
  });

  const together = keptMap<{ ids: string[]; at: number }>(
    live.kv,
    TOGETHER,
    TOGETHER_MS,
    (v) => strings(v?.ids),
  );
  const cards = keptMap<Card>(
    live.kv,
    CARDS,
    CARDS_MS,
    (v) =>
      typeof v?.chat === "string" &&
      typeof v.text === "string" &&
      Array.isArray(v.actions),
  );
  const came = keptMap<Came>(
    live.kv,
    CAME,
    CAME_MS,
    (v) => typeof v?.chat === "string" && typeof v.author === "string",
    CAME_MAX,
  );

  /** A request for what the record wants done, with the app there is. */
  async function ask<T>(
    method: Method,
    path: string,
    body?: Record<string, unknown> | FormData,
    ms?: number,
  ): Promise<T> {
    const account = live.account();
    if (account === null)
      throw new MessengerError("disconnected", "there is no app");
    try {
      return await api.call<T>(
        account,
        method,
        path,
        body,
        ms === undefined ? {} : { timeoutMs: ms },
      );
    } catch (e) {
      live.failed(account, e);
      throw e;
    }
  }

  // ------------------------------------------------------------------ in

  /** One long connection, for as long as it holds. */
  async function poll(
    account: LarkAccount,
    port: BridgePort,
    signal: AbortSignal,
    _first: boolean,
    opened: () => void,
  ): Promise<number> {
    const { url, pingMs } = await api.endpoint(account, signal);
    let ping = pingMs ?? options.pingMs ?? d.pingMs;
    const service = Number(new URL(url).searchParams.get("service_id") ?? 0);
    let came = 0;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (e) {
      throw new MessengerError(
        "unavailable",
        `${platform(account)}'s long connection cannot be opened: ${said(e)}`,
      );
    }
    ws.binaryType = "arraybuffer";
    const parts = new Map<
      string,
      { at: number; got: (Uint8Array | undefined)[] }
    >();
    let heard = Date.now();
    let timer: ReturnType<typeof setInterval> | undefined;
    let end!: (e?: unknown) => void;
    const ended = new Promise<void>((resolve, reject) => {
      let done = false;
      end = (e) => {
        if (done) return;
        done = true;
        if (e === undefined) resolve();
        else reject(e);
      };
    });
    const down = (why: string) =>
      new MessengerError(
        "unavailable",
        `${platform(account)}'s long connection ${why}`,
      );
    const send = (f: Frame) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(encodeFrame(f));
    };
    const sendPing = () =>
      send({
        seqId: 0n,
        logId: 0n,
        service,
        method: CONTROL,
        headers: [["type", "ping"]],
      });
    const stop = () => end();
    signal.addEventListener("abort", stop, { once: true });

    let chain = Promise.resolve();
    ws.onopen = () => {
      opened();
      sendPing();
      let last = Date.now();
      timer = setInterval(
        () => {
          // Nothing heard for two pings: it is gone, though nobody said so.
          if (Date.now() - heard > 2 * ping + 5_000)
            return end(down("went silent"));
          if (Date.now() - last >= ping) {
            last = Date.now();
            sendPing();
          }
        },
        Math.min(ping, 1_000),
      );
    };
    ws.onmessage = (ev) => {
      heard = Date.now();
      let f: Frame;
      try {
        f = decodeFrame(new Uint8Array(ev.data as ArrayBuffer));
      } catch (e) {
        return onError(e);
      }
      if (f.method === CONTROL) {
        if (header(f, "type") !== "pong" || !f.payload) return;
        try {
          const said = JSON.parse(fromUtf8.decode(f.payload)) as {
            PingInterval?: number;
          };
          if (said.PingInterval && said.PingInterval > 0)
            ping = said.PingInterval * 1000;
        } catch {
          // A pong is a pong.
        }
        return;
      }
      if (f.method !== DATA) return;
      chain = chain.then(() => data(f)).catch((e) => end(e));
    };
    ws.onclose = (ev) =>
      end(
        signal.aborted
          ? undefined
          : down(`closed (${ev.code}${ev.reason ? ` ${ev.reason}` : ""})`),
      );
    ws.onerror = () => end(signal.aborted ? undefined : down("failed"));

    /** An event, once all of it came; answered once it was taken. */
    async function data(f: Frame) {
      const type = header(f, "type");
      const payload = whole(f);
      if (!payload) return;
      const started = Date.now();
      const answer = (code: number) =>
        send({
          ...f,
          headers: [...f.headers, ["biz_rt", String(Date.now() - started)]],
          payload: utf8.encode(JSON.stringify({ code })),
        });
      if (type !== "event") return answer(200);
      let event: {
        header?: { event_type?: string; event_id?: string };
        event?: unknown;
      };
      try {
        event = JSON.parse(fromUtf8.decode(payload));
      } catch (e) {
        onError(e);
        return answer(200);
      }
      let taken: boolean;
      try {
        taken = await take(account, event, port, signal);
      } catch (e) {
        // The platform sends it again.
        answer(500);
        throw e;
      }
      // Given up on the way: unanswered, it comes again.
      if (!taken) return;
      came++;
      answer(200);
    }

    /** An event may come in parts. */
    function whole(f: Frame): Uint8Array | null {
      const sum = Number(header(f, "sum") ?? 1);
      if (!(sum > 1)) return f.payload ?? new Uint8Array();
      const seq = Number(header(f, "seq") ?? 0);
      const key = header(f, "message_id") ?? "";
      const now = Date.now();
      for (const [k, v] of parts) if (now - v.at > PARTS_MS) parts.delete(k);
      const at = parts.get(key) ?? {
        at: now,
        got: new Array(sum).fill(undefined),
      };
      parts.set(key, at);
      if (Number.isInteger(seq) && seq >= 0 && seq < sum)
        at.got[seq] = f.payload ?? new Uint8Array();
      if (at.got.some((p) => p === undefined)) return null;
      parts.delete(key);
      const all = new Uint8Array(
        at.got.reduce((n, p) => n + (p?.length ?? 0), 0),
      );
      let i = 0;
      for (const p of at.got as Uint8Array[]) {
        all.set(p, i);
        i += p.length;
      }
      return all;
    }

    try {
      await ended;
    } finally {
      signal.removeEventListener("abort", stop);
      if (timer) clearInterval(timer);
      ws.onclose = null;
      ws.onerror = null;
      ws.onmessage = null;
      if (
        ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING
      )
        ws.close();
      await chain.catch(() => undefined);
    }
    return came;
  }

  const names = new Map<string, { name: string | null; at: number }>();
  async function nameOf(
    account: LarkAccount,
    user: string,
    signal: AbortSignal,
  ) {
    if (options.names === false) return null;
    const known = names.get(user);
    if (known && Date.now() - known.at < NAME_MS) return known.name;
    let name: string | null = null;
    try {
      const got = await api.call<{ user?: { name?: string } }>(
        account,
        "GET",
        `/open-apis/contact/v3/users/${encodeURIComponent(user)}?user_id_type=open_id`,
        undefined,
        { signal },
      );
      name = got.user?.name || null;
    } catch {
      // The app may not see contacts: then nobody has a name.
    }
    names.set(user, { name, at: Date.now() });
    return name;
  }

  /** The app's bot's open_id, once it was told; null: not now (asked again next time). */
  const bots = new Map<string, string>();
  async function botOf(account: LarkAccount, signal: AbortSignal) {
    const known = bots.get(account.appId);
    if (known) return known;
    try {
      const got = await api.call<{ bot?: { open_id?: string } }>(
        account,
        "GET",
        "/open-apis/bot/v3/info",
        undefined,
        { signal },
      );
      if (got.bot?.open_id) bots.set(account.appId, got.bot.open_id);
      return got.bot?.open_id ?? null;
    } catch {
      return null;
    }
  }

  /** A group's name, by its chat id, for an hour; null: not known (nor asked again within that hour). */
  const chatNames = new Map<string, { name: string | null; at: number }>();
  async function chatNameOf(
    account: LarkAccount,
    chat: string,
    signal: AbortSignal,
  ) {
    const known = chatNames.get(chat);
    if (known && Date.now() - known.at < NAME_MS) return known.name;
    let name: string | null = null;
    try {
      const got = await api.call<{ name?: string }>(
        account,
        "GET",
        `/open-apis/im/v1/chats/${encodeURIComponent(chat)}`,
        undefined,
        { signal },
      );
      name = got.name || null;
    } catch {
      // The app may not see groups' names (`im:chat:readonly`): then they have none.
    }
    chatNames.set(chat, { name, at: Date.now() });
    return name;
  }

  /** False: it was given up on the way, and comes again. */
  async function take(
    account: LarkAccount,
    e: {
      header?: { event_type?: string; event_id?: string };
      event?: unknown;
    },
    port: BridgePort,
    signal: AbortSignal,
  ): Promise<boolean> {
    const type = e.header?.event_type;
    if (type === "im.message.message_read_v1") {
      const r = e.event as LarkRead;
      const reader = r.reader?.reader_id?.open_id;
      if (!reader || !accepts(reader)) return true;
      for (const m of r.message_id_list ?? [])
        await port.read(
          { chat: reader },
          await firstOf(reader, m),
          `lark:${reader}`,
        );
      return true;
    }
    if (type === "card.action.trigger") {
      const a = e.event as LarkCardAction;
      const user = a.operator?.open_id;
      const message = a.context?.open_message_id;
      const value = a.action?.value as { action?: unknown } | undefined;
      const card = message ? await cards.get(message) : undefined;
      const action = card?.actions.find((x) => x.id === value?.action);
      if (!user || !message || !card || !action || !accepts(user)) return true;
      const name = await nameOf(account, user, signal);
      // Pressed twice, it is said once.
      await port.ingest({
        chat: card.chat,
        ...(card.thread === undefined ? {} : { thread: card.thread }),
        author: {
          id: `lark:${user}`,
          kind: "person",
          ...(name ? { name } : {}),
        },
        externalId: `action:${message}:${user}:${action.id}`,
        body: { text: action.label },
        replyTo: await firstOf(card.chat, message),
      });
      return true;
    }
    if (type === "im.message.recalled_v1") {
      const r = e.event as LarkRecalled;
      const was = r.message_id ? await came.get(r.message_id) : undefined;
      if (!r.message_id || !was) return true;
      await port.ingest({
        chat: was.chat,
        ...(was.thread === undefined ? {} : { thread: was.thread }),
        author: { id: was.author, kind: "person" },
        kind: "retract",
        externalId: `recall:${r.message_id}`,
        target: r.message_id,
        body: { text: "" },
      });
      return true;
    }
    if (type === "im.chat.member.bot.added_v1") {
      const a = e.event as LarkBotAdded;
      const user = a.operator_id?.open_id;
      if (!a.chat_id || !user || !accepts(user)) return true;
      const name = await nameOf(account, user, signal);
      know(a.chat_id, name ?? undefined, user);
      const called = a.name || (await chatNameOf(account, a.chat_id, signal));
      await port.ingest({
        chat: a.chat_id,
        author: {
          id: `lark:${user}`,
          kind: "person",
          ...(name ? { name } : {}),
        },
        kind: "event",
        added: true,
        // Told again, it is one.
        externalId: `added:${a.chat_id}:${e.header?.event_id ?? user}`,
        body: { text: text.added() },
        ...(called ? { chatName: called } : {}),
      });
      return true;
    }
    if (type !== "im.message.receive_v1") return true;
    const { sender, message: msg } = e.event as LarkReceived;
    const user = sender?.sender_id?.open_id;
    if (!msg || !user || sender.sender_type !== "user" || !accepts(user))
      return true;
    const chat = msg.chat_type === "p2p" ? user : msg.chat_id;
    const name = await nameOf(account, user, signal);
    const input: Omit<IngestInput, "bridge" | "externalId" | "body"> = {
      chat,
      author: { id: `lark:${user}`, kind: "person", ...(name ? { name } : {}) },
    };
    // A topic is known by its first message, which is where an answer goes; that one is its own.
    if (msg.thread_id) input.thread = msg.root_id || msg.message_id;
    know(chat, name ?? undefined, user);
    for (const m of msg.mentions ?? []) know(chat, m.name, m.id?.open_id);
    const named = (msg.mentions ?? []).flatMap((m) =>
      m.id?.open_id ? [m.id.open_id] : [],
    );
    const bot = named.length ? await botOf(account, signal) : null;
    const others = named.filter((id) => id !== bot);
    if (others.length) input.mentions = others.map((id) => `lark:${id}`);
    if (bot !== null && named.includes(bot)) input.mentionsSelf = true;
    if (msg.chat_type !== "p2p") {
      const called = await chatNameOf(account, msg.chat_id, signal);
      if (called) input.chatName = called;
    }

    const read = readOf(msg);
    /** Each file is fetched once, also when it is both kept and written down. */
    const fetched = new Map<
      string,
      Promise<{ bytes: Uint8Array; mediaType?: string }>
    >();
    const fetch_ = (key: string, type: "image" | "file") => {
      const got =
        fetched.get(key) ??
        api.download(account, msg.message_id, key, type, maxFileBytes, signal);
      fetched.set(key, got);
      return got;
    };
    let files_ = 0;
    // Its files, and those of what it forwards: those come through it.
    const fileOf = ({
      kind,
      key,
      name,
      type,
    }: Read["files"][number]): InboundFile => ({
      key: `lark:${account.appId}:${msg.message_id}:${files_++}`,
      kind,
      name,
      from: input.author.id,
      chat,
      bytes: async () => (await fetch_(key, type)).bytes,
    });
    const found = read.files.map(fileOf);
    const forward = read.forward
      ? await forwardOf(account, msg.message_id, signal)
      : null;
    if (signal.aborted) return false;
    let more = 0;
    const held =
      forward &&
      heldIn(
        forward,
        msg.message_id,
        (n) => {
          more += n;
        },
        (r) => {
          const files = r.files.map(fileOf);
          found.push(...files);
          return files;
        },
      );
    const { attachments, notes } = await takeFiles(found, {
      save: files?.save,
      text,
      maxBytes: maxFileBytes,
      signal,
      onError,
    });
    // Given up in the middle of a file: that is no reason to go without it.
    if (signal.aborted) return false;
    /** What each forwarded message says, its files' words taken from those of the message. */
    const told = (subs: Held[]): ForwardedMessage[] =>
      subs.map(({ m, read: r, files: fs, under }) => {
        const missing = fs.filter((f) => notes.has(f));
        const said = [
          r.text,
          ...missing.map((f) => notes.get(f)),
          r.sticker ? text.sticker(null) : "",
          r.other ? text.other() : "",
        ]
          .filter(Boolean)
          .join("\n");
        for (const f of fs) notes.delete(f);
        const at = Number(m.create_time);
        return {
          name: m.sender?.name || null,
          at: at > 0 ? new Date(at).toISOString() : null,
          text: said,
          kept: fs.filter((f) => !missing.includes(f)).map((f) => f.kind),
          ...(r.forward ? { forwarded: told(under) } : {}),
        };
      });
    const forwarded = read.forward
      ? text.forwarded(held ? told(held) : null, more)
      : "";
    const voice = read.voice && (await words(account, read.voice, fetch_));
    // Written down, it needs no word that it was not kept.
    if (voice) for (const f of found) if (f.kind === "voice") notes.delete(f);
    // In a topic every message answers its first one: that is the thread, and no answer.
    const answers =
      msg.parent_id && !(input.thread && msg.parent_id === msg.root_id)
        ? msg.parent_id
        : undefined;
    const quote = answers ? await quoteOf(account, answers, signal) : null;
    if (signal.aborted) return false;
    const body = [
      quote,
      read.text,
      forwarded,
      ...notes.values(),
      voice ? text.voice(voice) : "",
      read.sticker ? text.sticker(null) : "",
      read.other ? text.other() : "",
    ]
      .filter(Boolean)
      .join("\n")
      .trim();
    if (!body && !attachments.length) return true;
    const at = Number(msg.create_time);
    await port.ingest({
      ...input,
      externalId: msg.message_id,
      body: { text: body, ...(attachments.length ? { attachments } : {}) },
      ...(at > 0
        ? { at: new Date(Math.min(at, Date.now())).toISOString() }
        : {}),
      ...(answers === undefined
        ? {}
        : { replyTo: await firstOf(chat, answers) }),
    });
    lastIn.set(keyOf(input), msg.message_id);
    await came.set(msg.message_id, {
      chat,
      ...(input.thread === undefined ? {} : { thread: input.thread }),
      author: input.author.id,
      at: Date.now(),
    });
    return true;
  }

  /** What a message they answer says, before their own; null: nothing to quote. */
  async function quoteOf(
    account: LarkAccount,
    message: string,
    signal: AbortSignal,
  ): Promise<string | null> {
    try {
      const got = await api.call<{ items?: LarkStored[] }>(
        account,
        "GET",
        `/open-apis/im/v1/messages/${encodeURIComponent(message)}`,
        undefined,
        { signal },
      );
      const m = got.items?.[0];
      if (
        !m ||
        m.deleted ||
        (m.msg_type !== "text" &&
          m.msg_type !== "post" &&
          m.msg_type !== "interactive")
      )
        return null;
      const said =
        m.msg_type === "interactive"
          ? ((await cards.get(message))?.text ?? "")
          : readOf({
              message_id: message,
              chat_id: "",
              message_type: m.msg_type,
              content: m.body?.content ?? "{}",
              mentions: (m.mentions ?? []).map((x) => ({
                key: x.key,
                ...(x.name ? { name: x.name } : {}),
              })),
            }).text;
      return said.trim() ? text.quote(quoted(said.trim())) : null;
    } catch {
      // The app may not read it: then only the link says what it answers.
      return null;
    }
  }

  /** What a forward holds, as the platform gives it: each message with the one it is in. Null: it could not be read. */
  async function forwardOf(
    account: LarkAccount,
    message: string,
    signal: AbortSignal,
  ): Promise<LarkStored[] | null> {
    try {
      const got = await api.call<{ items?: LarkStored[] }>(
        account,
        "GET",
        `/open-apis/im/v1/messages/${encodeURIComponent(message)}?user_id_type=open_id&with_sender_name=true`,
        undefined,
        { signal },
      );
      return (got.items ?? []).filter((m) => m.message_id !== message);
    } catch (e) {
      // In a group the app may need to read all its messages for this.
      if (!signal.aborted) onError(e);
      return null;
    }
  }

  /** A voice message, written down by the platform once the host made PCM of it; null when it was not. */
  async function words(
    account: LarkAccount,
    voice: { key: string; ms: number },
    fetch_: (
      key: string,
      type: "file",
    ) => Promise<{ bytes: Uint8Array; mediaType?: string }>,
  ): Promise<string | null> {
    if (!options.transcribe || voice.ms > VOICE_MS) return null;
    try {
      const pcm = await options.transcribe(await fetch_(voice.key, "file"));
      if (!pcm?.length) return null;
      const got = await api.call<{ recognition_text?: string }>(
        account,
        "POST",
        "/open-apis/speech_to_text/v1/speech/file_recognize",
        {
          speech: { speech: Buffer.from(pcm).toString("base64") },
          config: {
            file_id: createHash("sha256")
              .update(voice.key)
              .digest("hex")
              .slice(0, 16),
            format: "pcm",
            engine_type: "16k_auto",
          },
        },
        { timeoutMs: fileTimeoutMs },
      );
      return got.recognition_text?.trim() || null;
    } catch (e) {
      onError(e);
      return null;
    }
  }

  // ----------------------------------------------------------------- out

  const once = onceEach();

  const sentTogether = () => together.all();
  const rememberTogether = (chat: string, ids: string[]) =>
    together.set(`${chat}:${ids[0]}`, { ids, at: Date.now() });
  /** The id the record knows a message of ours by. */
  async function firstOf(chat: string, message: string): Promise<string> {
    for (const [k, v] of await sentTogether())
      if (k.startsWith(`${chat}:`) && v.ids.includes(message))
        return v.ids[0] ?? message;
    return message;
  }

  // Markdown, and who is named in it.

  const markdown = options.markdown !== false;
  /** Who wrote, or was named, in each chat: by name, their open_id. */
  const people = new Map<string, Map<string, string>>();
  const know = (
    chat: string,
    name: string | undefined,
    user: string | undefined,
  ) => {
    if (!name || !user || user === "all") return;
    const of = people.get(chat) ?? new Map<string, string>();
    people.delete(chat);
    people.set(chat, of);
    of.delete(name);
    of.set(name, user);
    if (of.size > 200) of.delete(of.keys().next().value as string);
    if (people.size > 500) people.delete(people.keys().next().value as string);
  };
  /**
   * What the record has, as the platform's Markdown: a link to something
   * that is not on the web is its text, a picture its link; `@name` of one
   * who is known in the chat is a mention, outside code.
   */
  function md(words: string, chat: string, as: "post" | "card"): string {
    const code: string[] = [];
    const keep = (t: string) => `\uE000${code.push(t) - 1}\uE000`;
    let out = words
      .replaceAll("\uE000", "")
      .replace(/```[\s\S]*?```|`[^`\n]+`/g, keep)
      .replace(
        /(!?)\[([^\]]*)\]\(([^)\s]+)\)/g,
        (all, pic: string, t: string, u: string) =>
          !outside.test(u) ? t : pic ? `[${t || u}](${u})` : all,
      );
    const named = [...(people.get(chat) ?? [])].sort(
      (a, b) => b[0].length - a[0].length,
    );
    for (const [name, user] of named)
      out = out.replaceAll(
        `@${name}`,
        keep(
          as === "post"
            ? `<at user_id="${user}">${name}</at>`
            : `<at id=${user}></at>`,
        ),
      );
    return out.replace(
      /\uE000(\d+)\uE000/g,
      (_, n: string) => code[Number(n)] ?? "",
    );
  }
  const postOf = (words: string, chat: string) => ({
    zh_cn: { content: [[{ tag: "md", text: md(words, chat, "post") }]] },
  });
  /** A card of JSON 2.0: the text, and a button for each action, the first the main one. */
  const cardOf = (
    words: string,
    actions: readonly OutAction[],
    chat: string,
  ) => ({
    schema: "2.0",
    config: { update_multi: true },
    body: {
      elements: [
        ...(words.trim()
          ? [{ tag: "markdown", content: md(words, chat, "card") }]
          : []),
        ...actions.map((a, i) => ({
          tag: "button",
          text: { tag: "plain_text", content: a.label },
          type: i === 0 ? "primary" : "default",
          behaviors: [{ type: "callback", value: { action: a.id } }],
        })),
      ],
    },
  });
  /** A text message's type and content. */
  const textOf = (
    words: string,
    chat: string,
  ): [string, Record<string, unknown>] =>
    markdown
      ? ["post", postOf(words || " ", chat)]
      : ["text", { text: format(words) || words || " " }];

  // Typing: a reaction on their last message.

  const emoji =
    options.typingEmoji === undefined ? d.typingEmoji : options.typingEmoji;
  const keyOf = (t: BridgeTarget) => `${t.chat}\n${t.thread ?? ""}`;
  /** Their last message in each chat. */
  const lastIn = new Map<string, string>();
  const reacting = new Map<
    string,
    {
      message: string;
      reaction: Promise<string | null>;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  function unreact(key: string) {
    const r = reacting.get(key);
    if (!r) return;
    reacting.delete(key);
    clearTimeout(r.timer);
    void r.reaction
      .then(
        (id) =>
          id &&
          ask(
            "DELETE",
            `/open-apis/im/v1/messages/${encodeURIComponent(r.message)}/reactions/${encodeURIComponent(id)}`,
          ),
      )
      .catch(() => undefined);
  }
  async function typing(target: BridgeTarget) {
    const key = keyOf(target);
    const message = lastIn.get(key);
    if (!emoji || !message) return;
    const shown = reacting.get(key);
    // It goes by itself when it is not said again.
    const timer = setTimeout(() => unreact(key), d.typingMs * 3);
    (timer as { unref?: () => void }).unref?.();
    if (shown?.message === message) {
      clearTimeout(shown.timer);
      shown.timer = timer;
      return;
    }
    if (shown) unreact(key);
    const reaction = ask<{ reaction_id?: string }>(
      "POST",
      `/open-apis/im/v1/messages/${encodeURIComponent(message)}/reactions`,
      { reaction_type: { emoji_type: emoji } },
    ).then((r) => r.reaction_id ?? null);
    reacting.set(key, { message, reaction: reaction.catch(() => null), timer });
    await reaction;
  }

  /**
   * One message. The platform sends one `uuid` once an hour: the same unit of
   * the same part tried again, after its answer was lost, is not sent twice.
   */
  async function post(
    target: BridgeTarget,
    answers: string | undefined,
    uuid: string,
    msgType: string,
    content: Record<string, unknown>,
    ms?: number,
  ): Promise<string> {
    const body = { msg_type: msgType, content: JSON.stringify(content), uuid };
    // In a topic, or as an answer: to the message it is about.
    const about = answers ?? target.thread;
    const sent = about
      ? await ask<{ message_id: string }>(
          "POST",
          `/open-apis/im/v1/messages/${encodeURIComponent(about)}/reply`,
          { ...body, ...(target.thread ? { reply_in_thread: true } : {}) },
          ms,
        )
      : await ask<{ message_id: string }>(
          "POST",
          `/open-apis/im/v1/messages?receive_id_type=${target.chat.startsWith("oc_") ? "chat_id" : "open_id"}`,
          { ...body, receive_id: target.chat },
          ms,
        );
    return sent.message_id;
  }

  /** An image as one, where the platform shows it; anything else as a file. */
  async function sendFile(
    target: BridgeTarget,
    answers: string | undefined,
    uuid: string,
    a: Attachment,
  ): Promise<string | null> {
    const file = await openFile(a, files?.open, onError);
    if (!file) return null;
    const blob = new Blob([file.bytes.slice()], {
      type: file.mediaType ?? "application/octet-stream",
    });
    try {
      if (
        /^image\/(jpeg|png|webp|gif|bmp|tiff)$/.test(file.mediaType ?? "") &&
        file.bytes.length <= d.imageBytes
      )
        try {
          const form = new FormData();
          form.set("image_type", "message");
          form.set("image", blob, a.name);
          const { image_key } = await ask<{ image_key: string }>(
            "POST",
            "/open-apis/im/v1/images",
            form,
            fileTimeoutMs,
          );
          return await post(
            target,
            answers,
            uuid,
            "image",
            { image_key },
            fileTimeoutMs,
          );
        } catch (e) {
          // Not an image after all, or not one it shows: as a file it may do.
          if (!isRefusal(e)) throw e;
        }
      if (!file.bytes.length || file.bytes.length > d.fileBytes)
        throw new MessengerError(
          "refused",
          `${a.name} is empty or larger than the platform takes`,
        );
      const form = new FormData();
      form.set("file_type", "stream");
      form.set("file_name", a.name);
      form.set("file", blob, a.name);
      const { file_key } = await ask<{ file_key: string }>(
        "POST",
        "/open-apis/im/v1/files",
        form,
        fileTimeoutMs,
      );
      return await post(
        target,
        answers,
        uuid,
        "file",
        { file_key },
        fileTimeoutMs,
      );
    } catch (e) {
      if (!isRefusal(e)) throw e;
      onError(e);
      return null;
    }
  }

  /** The messages a part becomes: its text (a card, with buttons), then each file. The first is the part's id. */
  function unitsOf(target: BridgeTarget, part: OutPart, key: string) {
    const attachments = files?.open ? (part.attachments ?? []) : [];
    const words = part.text;
    const actions = part.actions ?? [];
    const account = live.account();
    const uuid = (i: number) =>
      createHash("sha256")
        .update(
          `${account?.appId}\n${target.chat}\n${target.thread ?? ""}\n${key}\n${i}`,
        )
        .digest("hex")
        .slice(0, 40);
    const units: (() => Promise<string>)[] = [];
    // Only the first answers.
    const answers = () => (units.length ? undefined : part.replyTo);
    if (actions.length) {
      const to = answers();
      units.push(async () => {
        const id = await post(
          target,
          to,
          uuid(0),
          "interactive",
          cardOf(words, actions, target.chat),
        );
        await cards.set(id, {
          chat: target.chat,
          ...(target.thread === undefined ? {} : { thread: target.thread }),
          text: words,
          actions,
          at: Date.now(),
        });
        return id;
      });
    } else if (words || !attachments.length) {
      const to = answers();
      const n = units.length;
      units.push(() =>
        post(target, to, uuid(n), ...textOf(words, target.chat)),
      );
    }
    for (const a of attachments) {
      const to = answers();
      const n = units.length;
      units.push(
        async () =>
          (await sendFile(target, to, uuid(n), a)) ??
          post(target, to, uuid(n), ...textOf(text.notSent(a), target.chat)),
      );
    }
    return units;
  }

  /** It was taken back already, or is no more. */
  const gone = (e: unknown) =>
    /\b230011\b|\b231003\b|not exist|has been (recalled|deleted)/i.test(
      said(e),
    );

  async function remove(message: string) {
    try {
      await ask(
        "DELETE",
        `/open-apis/im/v1/messages/${encodeURIComponent(message)}`,
      );
    } catch (e) {
      if (!gone(e)) throw e;
    }
  }

  return {
    id,
    limits: { maxChars, attachments: files?.open !== undefined },
    get session() {
      return live.state;
    },
    use(account) {
      live.use(account);
    },
    connect: live.connect,
    async send(target, part, { key }) {
      const ids = await once(
        `${target.chat}\n${target.thread ?? ""}\n${key}`,
        unitsOf(target, part, key),
      );
      // Something was said: it is no longer being written.
      unreact(keyOf(target));
      if (ids.length > 1) await rememberTogether(target.chat, ids);
      return { externalId: ids[0] as string };
    },
    async edit(target, ids, parts) {
      const last = ids.length - 1;
      const words = ids.map((_, i) =>
        // More parts than messages: the last says the rest.
        (i === last ? parts.slice(i) : parts.slice(i, i + 1))
          .map((p) => p.text)
          .join("\n\n"),
      );
      if (words.some((w) => w.length > maxChars))
        throw new MessengerError(
          "refused",
          "the new text does not fit in the messages there are",
        );
      for (const [i, message] of ids.entries()) {
        const now = words[i] as string;
        const at = `/open-apis/im/v1/messages/${encodeURIComponent(message)}`;
        const card = await cards.get(message);
        if (card) {
          // Its buttons stay, unless they are said anew: `[]` takes them away.
          const actions =
            (i === 0 ? parts[0]?.actions : undefined) ?? card.actions;
          await ask("PATCH", at, {
            content: JSON.stringify(cardOf(now, actions, card.chat)),
          });
          await cards.set(message, {
            ...card,
            text: now,
            actions,
            at: Date.now(),
          });
        } else if (now) {
          const [msgType, content] = textOf(now, target.chat);
          await ask("PUT", at, {
            msg_type: msgType,
            content: JSON.stringify(content),
          });
        } else await remove(message);
      }
    },
    typingMs: d.typingMs,
    typing,
    async retract(target, ids) {
      const all = await sentTogether();
      for (const first of ids)
        for (const message of all.get(`${target.chat}:${first}`)?.ids ?? [
          first,
        ])
          await remove(message);
    },
  };
}

interface Read {
  text: string;
  /** Messages forwarded as one: what they are is asked for. */
  forward: boolean;
  /** A voice message: its file, and how long it is. */
  voice?: { key: string; ms: number };
  files: {
    kind: FileKind;
    key: string;
    name: string | null;
    type: "image" | "file";
  }[];
  sticker: boolean;
  other: boolean;
}

type PostElement = {
  tag?: string;
  text?: string;
  href?: string;
  user_name?: string;
  user_id?: string;
  image_key?: string;
  file_key?: string;
  emoji_type?: string;
};

/** What a message says, and the files it has. */
function readOf(msg: LarkMessage): Read {
  const out: Read = {
    text: "",
    forward: false,
    files: [],
    sticker: false,
    other: false,
  };
  let c: Record<string, unknown>;
  try {
    c = JSON.parse(msg.content) ?? {};
  } catch {
    c = {};
  }
  const s = (v: unknown) => (typeof v === "string" ? v : "");
  const named = (words: string) =>
    (msg.mentions ?? []).reduce(
      (t, m) => (m.key ? t.replaceAll(m.key, `@${m.name ?? ""}`) : t),
      words.replaceAll("@_all", "@all"),
    );
  switch (msg.message_type) {
    case "text":
      out.text = named(s(c.text));
      break;
    case "post": {
      // As it comes, or by language as it is sent.
      const post = (
        Array.isArray(c.content)
          ? c
          : Object.values(c).find((v) =>
              Array.isArray((v as { content?: unknown })?.content),
            )
      ) as { title?: string; content?: PostElement[][] } | undefined;
      const lines: string[] = [];
      if (post?.title) lines.push(post.title);
      for (const para of post?.content ?? []) {
        let line = "";
        for (const el of Array.isArray(para) ? para : []) {
          if (el.tag === "text" || el.tag === "md" || el.tag === "code_block")
            line += s(el.text);
          else if (el.tag === "a")
            line +=
              el.href && el.href !== el.text
                ? `${s(el.text)} (${el.href})`
                : s(el.text ?? el.href);
          else if (el.tag === "at")
            line += `@${named(s(el.user_name) || s(el.user_id))}`.replace(
              /^@@/,
              "@",
            );
          else if (el.tag === "emotion")
            line += el.emoji_type ? `[${el.emoji_type}]` : "";
          else if (el.tag === "img" && el.image_key)
            out.files.push({
              kind: "image",
              key: el.image_key,
              name: null,
              type: "image",
            });
          else if (el.tag === "media" && el.file_key)
            out.files.push({
              kind: "video",
              key: el.file_key,
              name: null,
              type: "file",
            });
        }
        lines.push(line);
      }
      out.text = lines.join("\n").trim();
      break;
    }
    case "image":
      if (c.image_key)
        out.files.push({
          kind: "image",
          key: s(c.image_key),
          name: null,
          type: "image",
        });
      break;
    case "file":
      if (c.file_key)
        out.files.push({
          kind: "file",
          key: s(c.file_key),
          name: s(c.file_name) || null,
          type: "file",
        });
      break;
    case "audio":
      if (c.file_key)
        out.voice = { key: s(c.file_key), ms: Number(c.duration) || 0 };
      if (c.file_key)
        out.files.push({
          kind: "voice",
          key: s(c.file_key),
          name: null,
          type: "file",
        });
      break;
    case "media":
      if (c.file_key)
        out.files.push({
          kind: "video",
          key: s(c.file_key),
          name: s(c.file_name) || null,
          type: "file",
        });
      break;
    case "sticker":
      out.sticker = true;
      break;
    case "merge_forward":
      out.forward = true;
      break;
    default:
      out.other = true;
  }
  return out;
}

interface Held {
  m: LarkStored;
  read: Read;
  files: InboundFile[];
  under: Held[];
}

/**
 * A forward's messages as a tree, each in the order written, from the flat
 * list the platform gives; at most `forwardMax` of them, the rest counted.
 * `filesOf` makes each message's files the record's, in that order.
 */
function heldIn(
  items: LarkStored[],
  root: string,
  left: (n: number) => void,
  filesOf: (read: Read) => InboundFile[],
): Held[] {
  const under = new Map<string, LarkStored[]>();
  for (const m of items) {
    const up = m.upper_message_id || root;
    under.set(up, [...(under.get(up) ?? []), m]);
  }
  const seen = new Set<string>([root]);
  /** How many there are under one, all the way down. */
  const size = (id: string): number =>
    (under.get(id) ?? []).reduce(
      (n, m) =>
        n +
        1 +
        (m.message_id && !seen.has(m.message_id) ? size(m.message_id) : 0),
      0,
    );
  let count = 0;
  const tree = (id: string): Held[] => {
    const out: Held[] = [];
    const kids = [...(under.get(id) ?? [])].sort(
      (a, b) => Number(a.create_time ?? 0) - Number(b.create_time ?? 0),
    );
    for (const m of kids) {
      const mine = m.message_id;
      if (mine && seen.has(mine)) continue;
      if (mine) seen.add(mine);
      if (count >= bridgesDefaults.lark.forwardMax) {
        left(1 + (mine ? size(mine) : 0));
        continue;
      }
      count++;
      const read = readOf({
        message_id: mine ?? "",
        chat_id: "",
        message_type: m.msg_type ?? "",
        content: m.body?.content ?? "{}",
        mentions: (m.mentions ?? []).map((x) => ({
          key: x.key,
          ...(x.name ? { name: x.name } : {}),
        })),
      });
      out.push({
        m,
        read,
        files: filesOf(read),
        under: read.forward && mine ? tree(mine) : [],
      });
    }
    return out;
  };
  return tree(root);
}
