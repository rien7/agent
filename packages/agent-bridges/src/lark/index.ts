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
 *   when the app may.
 * - The bot can write first to anyone the app is available to: a contact is
 *   reached by `{ chat: "<open_id>" }`.
 */

import { createHash } from "node:crypto";
import type { Attachment, IngestInput } from "@rien7/agent-inbox";
import type {
  Bridge,
  BridgePort,
  BridgeTarget,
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
  type MessengerText,
  messengerText,
  plainText,
} from "../messenger/text.ts";
import {
  type LarkAccount,
  type LarkMessage,
  type LarkRead,
  type LarkReceived,
  larkApi,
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
  /** What is written here, as the platform shows a text message. Must not make it longer. Default: `plainText`. */
  format?: (text: string) => string;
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

type Together = Map<string, { ids: string[]; at: number }>;

/** What of it was stored and is what it should be. */
function togetherOf(stored: unknown): Together {
  const all: Together = new Map();
  if (typeof stored !== "object" || stored === null) return all;
  for (const [key, v] of Object.entries(stored))
    if (
      Array.isArray(v?.ids) &&
      v.ids.every((id: unknown) => typeof id === "string") &&
      typeof v.at === "number"
    )
      all.set(key, v);
  return all;
}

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

  /** A request for what the record wants done, with the app there is. */
  async function ask<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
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
      let event: { header?: { event_type?: string }; event?: unknown };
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

  /** False: it was given up on the way, and comes again. */
  async function take(
    account: LarkAccount,
    e: { header?: { event_type?: string }; event?: unknown },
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
    if (msg.thread_id && msg.root_id) input.thread = msg.root_id;

    const read = readOf(msg);
    const found = read.files.map(
      ({ kind, key, name, type }, i): InboundFile => ({
        key: `lark:${account.appId}:${msg.message_id}:${i}`,
        kind,
        name,
        from: input.author.id,
        chat,
        bytes: async () =>
          (
            await api.download(
              account,
              msg.message_id,
              key,
              type,
              maxFileBytes,
              signal,
            )
          ).bytes,
      }),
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
    const body = [
      read.text,
      ...notes.values(),
      read.sticker ? text.sticker(null) : "",
      read.other ? text.other() : "",
    ]
      .filter(Boolean)
      .join("\n")
      .trim();
    if (!body && !attachments.length) return true;
    // In a topic every message answers its first one: that is the thread, and no answer.
    const answers =
      msg.parent_id && !(input.thread && msg.parent_id === msg.root_id)
        ? msg.parent_id
        : undefined;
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
    return true;
  }

  // ----------------------------------------------------------------- out

  const once = onceEach();

  let together: Together | null = null;
  /** What was kept from before is in `together`: there is no storage until the bridge is connected. */
  let kvRead = false;
  async function sentTogether(): Promise<Together> {
    const kv = live.kv();
    if (together && (kvRead || !kv)) return together;
    const kept = togetherOf(await kv?.get(TOGETHER));
    kvRead = kv !== null;
    together = new Map([...kept, ...(together ?? [])]);
    return together;
  }
  async function rememberTogether(chat: string, ids: string[]) {
    const all = await sentTogether();
    const now = Date.now();
    all.set(`${chat}:${ids[0]}`, { ids, at: now });
    for (const [k, v] of all) if (now - v.at > TOGETHER_MS) all.delete(k);
    await live.kv()?.set(TOGETHER, Object.fromEntries(all));
  }
  /** The id the record knows a message of ours by. */
  async function firstOf(chat: string, message: string): Promise<string> {
    for (const [k, v] of await sentTogether())
      if (k.startsWith(`${chat}:`) && v.ids.includes(message))
        return v.ids[0] ?? message;
    return message;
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

  /** The messages a part becomes: its text, then each file. The first is the part's id. */
  function unitsOf(target: BridgeTarget, part: OutPart, key: string) {
    const attachments = files?.open ? (part.attachments ?? []) : [];
    const words = part.text ? format(part.text) || part.text : "";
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
    if (words || !attachments.length) {
      const to = answers();
      const n = units.length;
      units.push(() =>
        post(target, to, uuid(n), "text", { text: words || " " }),
      );
    }
    for (const a of attachments) {
      const to = answers();
      const n = units.length;
      units.push(
        async () =>
          (await sendFile(target, to, uuid(n), a)) ??
          post(target, to, uuid(n), "text", { text: text.notSent(a) }),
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
      if (ids.length > 1) await rememberTogether(target.chat, ids);
      return { externalId: ids[0] as string };
    },
    async edit(_target, ids, parts) {
      const last = ids.length - 1;
      const words = ids.map((_, i) =>
        // More parts than messages: the last says the rest.
        (i === last ? parts.slice(i) : parts.slice(i, i + 1))
          .map((p) => format(p.text) || p.text)
          .join("\n\n"),
      );
      if (words.some((w) => w.length > maxChars))
        throw new MessengerError(
          "refused",
          "the new text does not fit in the messages there are",
        );
      for (const [i, message] of ids.entries())
        if (words[i])
          await ask(
            "PUT",
            `/open-apis/im/v1/messages/${encodeURIComponent(message)}`,
            {
              msg_type: "text",
              content: JSON.stringify({ text: words[i] }),
            },
          );
        else await remove(message);
    },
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
  const out: Read = { text: "", files: [], sticker: false, other: false };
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
    default:
      out.other = true;
  }
  return out;
}
