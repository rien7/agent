/**
 * A Telegram bot as a bridge, over the Bot API with long polling: it works
 * behind any network that lets requests out, and needs no address of its own.
 *
 * - A chat is Telegram's chat id (a person's own id in a private chat), a
 *   thread a forum topic; an external id is the message id, which both
 *   directions share.
 * - An author is `telegram:<user id>`. Whom a message names by a mention
 *   without a username is in its `mentions` the same way; an @ of the bot,
 *   a command to it, or an answer to what it said is `mentionsSelf`. A
 *   group's title is `chatName`. The bot being added to a group is an event
 *   from whoever added it (`added`).
 * - Another bot is an author of kind `agent`; the bot's own messages are
 *   never taken. Telegram gives a bot another bot's messages only where both
 *   turned on Bot-to-Bot Communication Mode in @BotFather (in a group: one of
 *   them, and then only a command to it or an answer to it).
 * - A bot cannot write first to a person: someone it knows is reached in the
 *   chat they began (`{ chat: "<user id>" }`). It can to another bot, by its
 *   @username: `open` finds the chat (`telegramPeer` does for a host).
 */

import type { IngestInput } from "@rien7/agent-inbox";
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
  type OpenedFile,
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
  quoted,
} from "../messenger/text.ts";
import {
  botOf,
  type TgChat,
  type TgEntity,
  type TgFile,
  type TgMessage,
  type TgUpdate,
  type TgUser,
  telegramApi,
} from "./api.ts";

export { bridgesDefaults } from "../defaults.ts";

export interface TelegramBridgeOptions {
  /** The bridge's id here (`Binding.bridge`). Default: `telegram`. */
  id?: string;
  /** The bot's token. Null: none yet (`use` gives it one). */
  token: string | null;
  /**
   * Whose messages are taken: Telegram user ids. Anyone can find a bot and
   * write to it, so this has no default. `anyone`: the inbox's `identify`
   * and `route` decide; files are fetched before they are asked.
   */
  from: readonly string[] | "anyone";
  files?: MessengerFiles;
  /** Default: `messengerText`, in English. */
  text?: Partial<MessengerText>;
  /** What is written here, as Telegram shows it (as it is, without markup). Must not make it longer. Default: `plainText`. */
  format?: (text: string) => string;
  /** The Bot API server. Default: bridgesDefaults.telegram.baseUrl. */
  baseUrl?: string;
  fetch?: Fetch;
  /** Default: bridgesDefaults.telegram.pollSeconds. */
  pollSeconds?: number;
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
  /** Whether the bot's token works has changed. */
  onSession?: (state: SessionState, problem: string | null) => void;
  /** Something went on without a part of it: a file that could not be fetched, kept, read or sent. */
  onError?: (error: unknown) => void;
}

export interface TelegramBridge extends Bridge {
  readonly session: SessionState;
  /** Another token, or null for none. Takes effect at once, connected or not. */
  use(token: string | null): void;
}

/** Whose token it is; rejects when Telegram refuses it. For a host that is given one. */
export async function telegramBot(
  token: string,
  options: Pick<TelegramBridgeOptions, "baseUrl" | "fetch" | "timeoutMs"> = {},
): Promise<{ id: string; username: string | null; name: string | null }> {
  botOf(token);
  const me = await telegramApi({
    baseUrl: options.baseUrl ?? bridgesDefaults.telegram.baseUrl,
    fetch: options.fetch ?? ((r) => fetch(r)),
    timeoutMs: options.timeoutMs ?? bridgesDefaults.messenger.timeoutMs,
    fileTimeoutMs: bridgesDefaults.messenger.fileTimeoutMs,
  }).call<TgUser>(token, "getMe");
  return {
    id: String(me.id),
    username: me.username ?? null,
    name: me.first_name ?? null,
  };
}

/**
 * Who an @username or an id is, as the chat with them: a bot's is where two
 * bots talk. Rejects when Telegram does not know them, or will not say.
 */
export async function telegramPeer(
  token: string,
  peer: string,
  options: Pick<TelegramBridgeOptions, "baseUrl" | "fetch" | "timeoutMs"> = {},
): Promise<{ id: string; username: string | null; name: string | null }> {
  botOf(token);
  const chat = await telegramApi({
    baseUrl: options.baseUrl ?? bridgesDefaults.telegram.baseUrl,
    fetch: options.fetch ?? ((r) => fetch(r)),
    timeoutMs: options.timeoutMs ?? bridgesDefaults.messenger.timeoutMs,
    fileTimeoutMs: bridgesDefaults.messenger.fileTimeoutMs,
  }).call<TgChat>(token, "getChat", { chat_id: peerOf(peer) });
  return chatPeer(chat);
}

/** What Telegram takes for a chat: an id, or an @username. */
function peerOf(peer: string): string {
  const it = peer.trim();
  if (/^-?\d+$/.test(it)) return it;
  const name = /^@?([A-Za-z]\w{3,31})$/.exec(it)?.[1];
  if (!name)
    throw new MessengerError(
      "refused",
      `${JSON.stringify(peer)} is no Telegram id or @username`,
    );
  return `@${name}`;
}

function chatPeer(chat: TgChat) {
  if (chat.type !== undefined && chat.type !== "private")
    throw new MessengerError("refused", `that is a ${chat.type}, not someone`);
  const name = [chat.first_name, chat.last_name].filter(Boolean).join(" ");
  return {
    id: String(chat.id),
    username: chat.username ?? null,
    name: name || null,
  };
}

/** Where the next poll starts, until a poll has told Telegram so. */
const PLACE = "place";
/**
 * After a quiet week Telegram's update ids start anywhere, also lower. An old
 * place would then drop what is new; without one, what was taken comes again
 * at most, and is known.
 */
const PLACE_MS = 24 * 3_600_000;
/** Which messages were sent as several: the first one's id is the entry's. */
const TOGETHER = "together";
/** Telegram lets a bot take back a message for this long. */
const TOGETHER_MS = 48 * 3_600_000;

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

/** What a message can hold that nothing is made of. */
const NOT_TAKEN = [
  "checklist",
  "contact",
  "dice",
  "game",
  "location",
  "paid_media",
  "poll",
  "story",
  "venue",
];

export function telegramBridge(options: TelegramBridgeOptions): TelegramBridge {
  const id = options.id ?? "telegram";
  const d = { ...bridgesDefaults.messenger, ...bridgesDefaults.telegram };
  const { maxChars, captionChars, photoBytes } = d;
  const maxFileBytes = options.maxFileBytes ?? d.maxFileBytes;
  const fileTimeoutMs = options.fileTimeoutMs ?? d.fileTimeoutMs;
  const text: MessengerText = { ...messengerText, ...options.text };
  const format = options.format ?? plainText;
  const { files } = options;
  const onError = told(options.onError);
  const api = telegramApi({
    baseUrl: options.baseUrl ?? d.baseUrl,
    fetch: options.fetch ?? ((r) => fetch(r)),
    timeoutMs: options.timeoutMs ?? d.timeoutMs,
    fileTimeoutMs,
  });
  const accepts = (user: string) =>
    options.from === "anyone" || options.from.includes(user);
  if (options.token !== null) botOf(options.token);

  const live = session<string>({
    account: options.token,
    expiredPauseMs: options.expiredPauseMs ?? d.expiredPauseMs,
    emptyPollGapMs: options.emptyPollGapMs ?? d.emptyPollGapMs,
    onSession: options.onSession,
    poll,
  });

  /** A request for what the record wants done, with the account there is. */
  async function ask<T>(
    method: string,
    params: Record<string, unknown> | FormData,
    timeoutMs?: number,
  ): Promise<T> {
    const token = live.account();
    if (token === null)
      throw new MessengerError("disconnected", "there is no bot token");
    try {
      return await api.call<T>(
        token,
        method,
        params,
        timeoutMs === undefined ? {} : { timeoutMs },
      );
    } catch (e) {
      live.failed(token, e);
      throw e;
    }
  }

  // ------------------------------------------------------------------ in

  async function poll(
    token: string,
    port: BridgePort,
    signal: AbortSignal,
    first: boolean,
  ) {
    const bot = botOf(token);
    const place = (await port.kv.get(PLACE)) as
      | { bot: string; offset: number; at: number }
      | undefined;
    const offset =
      place?.bot === bot && Date.now() - place.at < PLACE_MS
        ? place.offset
        : null;
    const updates = await api.updates(
      token,
      offset,
      first ? 0 : (options.pollSeconds ?? d.pollSeconds),
      signal,
    );
    if (updates === null) return 0;
    // Telegram has let go of all before it now, and gives the rest unasked.
    if (place && !updates.length) await port.kv.set(PLACE, undefined);
    for (const u of updates) {
      if (signal.aborted) break;
      if (!(await take(token, bot, u, port, signal))) break;
      await port.kv.set(PLACE, {
        bot,
        offset: u.update_id + 1,
        at: Date.now(),
      });
    }
    return updates.length;
  }

  /** The bot's username, by its id, once it was told. */
  const usernames = new Map<string, string>();
  async function usernameOf(token: string, bot: string) {
    const known = usernames.get(bot);
    if (known) return known;
    try {
      const me = await api.call<TgUser>(token, "getMe");
      if (me.username) usernames.set(bot, me.username.toLowerCase());
      return me.username?.toLowerCase() ?? null;
    } catch {
      return null;
    }
  }

  /** Whom it names, and whether that is the bot (`bot`: its id). */
  async function namedIn(token: string, bot: string, msg: TgMessage) {
    const out: Pick<IngestInput, "mentions" | "mentionsSelf"> = {};
    const all: [string, TgEntity][] = [
      ...(msg.entities ?? []).map((e): [string, TgEntity] => [
        msg.text ?? "",
        e,
      ]),
      ...(msg.caption_entities ?? []).map((e): [string, TgEntity] => [
        msg.caption ?? "",
        e,
      ]),
    ];
    const people = all.flatMap(([, e]) =>
      e.type === "text_mention" && e.user ? [String(e.user.id)] : [],
    );
    const others = [...new Set(people.filter((id) => id !== bot))];
    if (others.length) out.mentions = others.map((id) => `telegram:${id}`);
    const by = all.flatMap(([text, e]) => {
      const it = text.slice(e.offset, e.offset + e.length).toLowerCase();
      if (e.type === "mention") return [it.slice(1)];
      if (e.type === "bot_command" && it.includes("@"))
        return [it.slice(it.indexOf("@") + 1)];
      return [];
    });
    const self =
      people.includes(bot) ||
      String(msg.reply_to_message?.from?.id) === bot ||
      (by.length > 0 && by.includes((await usernameOf(token, bot)) ?? ""));
    if (self) out.mentionsSelf = true;
    return out;
  }

  /** False: it was given up on the way, and comes again. */
  async function take(
    token: string,
    bot: string,
    u: TgUpdate,
    port: BridgePort,
    signal: AbortSignal,
  ): Promise<boolean> {
    const msg = u.message ?? u.edited_message;
    const from = msg?.from;
    if (!msg || !from || String(from.id) === bot || !accepts(String(from.id)))
      return true;
    const chat = String(msg.chat.id);
    const name = [from.first_name, from.last_name].filter(Boolean).join(" ");
    const input: Omit<IngestInput, "bridge" | "externalId" | "body"> = {
      chat,
      author: {
        id: `telegram:${from.id}`,
        kind: from.is_bot ? "agent" : "person",
        ...(name || from.username ? { name: name || `${from.username}` } : {}),
      },
    };
    if (msg.is_topic_message && msg.message_thread_id !== undefined)
      input.thread = String(msg.message_thread_id);
    if (msg.chat.title) input.chatName = msg.chat.title;

    if (
      u.message &&
      (msg.new_chat_members?.some((m) => String(m.id) === bot) ||
        msg.group_chat_created ||
        msg.supergroup_chat_created)
    ) {
      await port.ingest({
        ...input,
        kind: "event",
        added: true,
        externalId: String(msg.message_id),
        body: { text: text.added() },
      });
      return true;
    }

    if (!u.message) {
      // A place that moves is "edited" all the time.
      if (NOT_TAKEN.some((k) => k in msg)) return true;
      // What it says now. Its files are those it came with.
      const now = textOf(msg, new Map());
      if (now)
        await port.ingest({
          ...input,
          kind: "edit",
          externalId: `edit:${u.update_id}`,
          target: String(msg.message_id),
          body: { text: now },
        });
      return true;
    }

    const found = filesOf(msg).map(
      ({ kind, file }, i): InboundFile => ({
        key: `telegram:${bot}:${chat}:${msg.message_id}:${i}`,
        kind,
        name: file.file_name ?? null,
        ...(file.mime_type === undefined ? {} : { mediaType: file.mime_type }),
        ...(file.file_size === undefined ? {} : { size: file.file_size }),
        from: input.author.id,
        chat,
        bytes: () => api.download(token, file.file_id, maxFileBytes, signal),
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
    const body = textOf(msg, notes);
    if (!body && !attachments.length) return true;
    const answers = msg.reply_to_message?.message_id;
    await port.ingest({
      ...input,
      ...(await namedIn(token, bot, msg)),
      externalId: String(msg.message_id),
      body: { text: body, ...(attachments.length ? { attachments } : {}) },
      ...(msg.date === undefined
        ? {}
        : {
            at: new Date(Math.min(msg.date * 1000, Date.now())).toISOString(),
          }),
      ...(answers === undefined
        ? {}
        : { replyTo: await firstOf(chat, String(answers)) }),
    });
    return true;
  }

  function textOf(msg: TgMessage, notes: Map<InboundFile, string>): string {
    const out: (string | null | undefined)[] = [];
    const answered = msg.reply_to_message;
    const quote = msg.quote?.text ?? answered?.text ?? answered?.caption;
    if (quote) out.push(text.quote(quoted(quote)));
    out.push(msg.text, msg.caption, ...notes.values());
    if (msg.sticker) out.push(text.sticker(msg.sticker.emoji ?? null));
    if (NOT_TAKEN.some((k) => k in msg)) out.push(text.other());
    return out.filter(Boolean).join("\n").trim();
  }

  // ----------------------------------------------------------------- out

  const where = (t: BridgeTarget) => ({
    chat_id: t.chat,
    ...(t.thread === undefined ? {} : { message_thread_id: Number(t.thread) }),
  });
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

  const sendText = async (to: object, words: string) =>
    String(
      (
        await ask<{ message_id: number }>("sendMessage", {
          ...to,
          text: words,
        })
      ).message_id,
    );

  /** As a photo where Telegram shows one, otherwise as a document. */
  async function sendFile(
    to: Record<string, unknown>,
    name: string,
    file: OpenedFile,
    caption: string,
  ): Promise<string> {
    const as = async (method: string, field: string) => {
      const form = new FormData();
      for (const [k, v] of Object.entries(to))
        form.set(k, typeof v === "object" ? JSON.stringify(v) : String(v));
      const type = file.mediaType ?? "application/octet-stream";
      form.set(field, new Blob([file.bytes.slice()], { type }), name);
      if (caption) form.set("caption", caption);
      const sent = await ask<{ message_id: number }>(
        method,
        form,
        fileTimeoutMs,
      );
      return String(sent.message_id);
    };
    if (
      /^image\/(jpeg|png|webp)$/.test(file.mediaType ?? "") &&
      file.bytes.length <= photoBytes
    )
      try {
        return await as("sendPhoto", "photo");
      } catch (e) {
        // Too long, too narrow, not an image after all: as a file it may do.
        if (!isRefusal(e)) throw e;
      }
    return as("sendDocument", "document");
  }

  /** The messages a part becomes. Its first one carries the text, and is the part's id. */
  function unitsOf(target: BridgeTarget, part: OutPart) {
    const attachments = files?.open ? (part.attachments ?? []) : [];
    const words = part.text ? format(part.text) || part.text : "";
    const answers =
      part.replyTo === undefined
        ? {}
        : {
            reply_parameters: {
              message_id: Number(part.replyTo),
              allow_sending_without_reply: true,
            },
          };
    const caption = words.length <= captionChars ? words : "";
    const units: (() => Promise<string>)[] = [];
    const to = () => ({
      ...where(target),
      ...(units.length ? {} : answers),
    });
    if (!attachments.length || (words && !caption)) {
      const at = to();
      units.push(() => sendText(at, words));
    }
    for (const [i, a] of attachments.entries()) {
      const at = to();
      const under = i === 0 ? caption : "";
      units.push(async () => {
        const file = await openFile(a, files?.open, onError);
        if (file)
          try {
            return await sendFile(at, a.name, file, under);
          } catch (e) {
            if (!isRefusal(e)) throw e;
            onError?.(e);
          }
        return sendText(
          at,
          [under, text.notSent(a)].filter(Boolean).join("\n\n"),
        );
      });
    }
    return units;
  }

  const gone = (e: unknown) => /message to delete not found/i.test(said(e));

  async function remove(target: BridgeTarget, message: string) {
    try {
      await ask("deleteMessage", {
        chat_id: target.chat,
        message_id: Number(message),
      });
    } catch (e) {
      if (!gone(e)) throw e;
    }
  }

  async function rewrite(target: BridgeTarget, message: string, words: string) {
    const at = { chat_id: target.chat, message_id: Number(message) };
    const unless = (e: unknown, re: RegExp) => {
      if (!re.test(said(e))) throw e;
    };
    const same = /message is not modified/i;
    try {
      await ask("editMessageText", { ...at, text: words });
    } catch (e) {
      if (same.test(said(e))) return;
      // It is the caption of a file.
      unless(e, /no text in the message/i);
      await ask("editMessageCaption", { ...at, caption: words }).catch((e) =>
        unless(e, same),
      );
    }
  }

  return {
    id,
    limits: { maxChars, attachments: files?.open !== undefined },
    get session() {
      return live.state;
    },
    use(token) {
      if (token !== null) botOf(token);
      live.use(token);
    },
    connect: live.connect,
    // One chat a pair: a title has nowhere to go.
    async open(peer) {
      const chat = await ask<TgChat>("getChat", { chat_id: peerOf(peer) });
      return { chat: chatPeer(chat).id };
    },
    async send(target, part, { key }) {
      const ids = await once(`${target.chat}\n${key}`, unitsOf(target, part));
      if (ids.length > 1) await rememberTogether(target.chat, ids);
      return { externalId: ids[0] as string };
    },
    async edit(target, ids, parts) {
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
        if (words[i]) await rewrite(target, message, words[i] as string);
        else await remove(target, message);
    },
    async retract(target, ids) {
      const all = await sentTogether();
      for (const first of ids)
        for (const message of all.get(`${target.chat}:${first}`)?.ids ?? [
          first,
        ])
          await remove(target, message);
    },
    typingMs: bridgesDefaults.telegram.typingMs,
    async typing(target) {
      await ask("sendChatAction", { ...where(target), action: "typing" });
    },
  };
}

function filesOf(msg: TgMessage): { kind: FileKind; file: TgFile }[] {
  const out: { kind: FileKind; file: TgFile }[] = [];
  const area = (p: { file_size?: number; width?: number; height?: number }) =>
    p.file_size ?? (p.width ?? 0) * (p.height ?? 0);
  const [largest] = [...(msg.photo ?? [])].sort((a, b) => area(b) - area(a));
  if (largest)
    out.push({ kind: "image", file: { mime_type: "image/jpeg", ...largest } });
  // An animation is said twice, also as a document.
  if (msg.document) out.push({ kind: "file", file: msg.document });
  else if (msg.animation) out.push({ kind: "video", file: msg.animation });
  if (msg.voice) out.push({ kind: "voice", file: msg.voice });
  if (msg.audio) out.push({ kind: "audio", file: msg.audio });
  if (msg.video) out.push({ kind: "video", file: msg.video });
  if (msg.video_note) out.push({ kind: "video", file: msg.video_note });
  return out;
}
