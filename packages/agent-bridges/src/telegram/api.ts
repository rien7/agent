/** The Telegram Bot API (https://core.telegram.org/bots/api), as far as the bridge needs it. */

import { MessengerError, said } from "../messenger/error.ts";
import { readCapped, TooLarge } from "../messenger/files.ts";
import { type Fetch, within } from "../messenger/session.ts";

export interface TgUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
}

/** What `getChat` tells of a chat; of a private one, who it is with. */
export interface TgChat {
  id: number;
  type?: string;
  title?: string;
  username?: string;
  first_name?: string;
  last_name?: string;
}

export interface TgFile {
  file_id: string;
  file_size?: number;
  file_name?: string;
  mime_type?: string;
}

/** A part of a message's text that means something: an @, a command, a link. Offsets in UTF-16 units. */
export interface TgEntity {
  type: string;
  offset: number;
  length: number;
  /** `text_mention`: who, when they have no username. */
  user?: TgUser;
}

export interface TgMessage {
  message_id: number;
  message_thread_id?: number;
  is_topic_message?: boolean;
  date?: number;
  from?: TgUser;
  chat: { id: number; type?: string; title?: string };
  text?: string;
  caption?: string;
  entities?: TgEntity[];
  caption_entities?: TgEntity[];
  photo?: (TgFile & { width?: number; height?: number })[];
  animation?: TgFile;
  document?: TgFile;
  voice?: TgFile;
  audio?: TgFile;
  video?: TgFile;
  video_note?: TgFile;
  sticker?: { emoji?: string };
  reply_to_message?: {
    message_id: number;
    from?: TgUser;
    text?: string;
    caption?: string;
  };
  quote?: { text?: string };
  /** Who joined; the bot itself, when it was added. */
  new_chat_members?: TgUser[];
  /** The group was made with the bot in it. */
  group_chat_created?: true;
  supergroup_chat_created?: true;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  edited_message?: TgMessage;
}

interface Reply {
  ok: boolean;
  result?: unknown;
  error_code?: number;
  description?: string;
  parameters?: { retry_after?: number };
}

/** The bot a token is of. Its first half is the bot's id, and no secret. */
export function botOf(token: string): string {
  const id = /^(\d+):\S+$/.exec(token)?.[1];
  if (!id) throw new Error("this is not a Telegram bot token");
  return id;
}

const BOT_TO_BOT = [
  "user_bot_to_bot_disabled",
  "bot_to_bot",
  "can't send messages to bots",
];

const NOT_STARTED = [
  "blocked by the user",
  "chat not found",
  "can't initiate conversation",
  "user is deactivated",
];

export interface TelegramApi {
  call<T>(
    token: string,
    method: string,
    params?: Record<string, unknown> | FormData,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T>;
  /** Null when nothing came in time. */
  updates(
    token: string,
    offset: number | null,
    pollSeconds: number,
    signal: AbortSignal,
  ): Promise<TgUpdate[] | null>;
  download(
    token: string,
    fileId: string,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array>;
}

export function telegramApi(o: {
  baseUrl: string;
  fetch: Fetch;
  timeoutMs: number;
  fileTimeoutMs: number;
}): TelegramApi {
  const base = o.baseUrl.replace(/\/+$/, "");
  /** The token is in every address, and errors quote addresses. */
  const hush = (token: string, text: string) =>
    text.replaceAll(token, "<token>");

  const request = async (
    token: string,
    path: string,
    init: RequestInit,
    time: ReturnType<typeof within>,
  ): Promise<Response> => {
    try {
      return await o.fetch(
        new Request(`${base}/${path}`, { ...init, signal: time.signal }),
      );
    } catch (e) {
      throw new MessengerError(
        "unavailable",
        `Telegram cannot be reached: ${hush(token, said(e))}`,
      );
    }
  };

  async function call<T>(
    token: string,
    method: string,
    params: Record<string, unknown> | FormData = {},
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
    time = within(options.timeoutMs ?? o.timeoutMs, options.signal),
  ): Promise<T> {
    const form = params instanceof FormData;
    const res = await request(
      token,
      `bot${token}/${method}`,
      {
        method: "POST",
        ...(form ? {} : { headers: { "content-type": "application/json" } }),
        body: form ? params : JSON.stringify(params),
      },
      time,
    );
    // An empty body reads as null in some runtimes, instead of failing.
    const reply = (await res.json().catch(() => null)) as Reply | null;
    if (!reply)
      throw new MessengerError(
        res.status >= 400 && res.status < 500 ? "refused" : "unavailable",
        `Telegram answered ${method} with HTTP ${res.status} and no JSON`,
      );
    if (reply.ok) return reply.result as T;
    throw failure(
      method,
      reply.error_code ?? res.status,
      hush(token, reply.description ?? ""),
      reply.parameters?.retry_after,
    );
  }

  return {
    call,
    async updates(token, offset, pollSeconds, signal) {
      const time = within(pollSeconds * 1000 + o.timeoutMs, signal);
      try {
        const got = await call<TgUpdate[]>(
          token,
          "getUpdates",
          {
            ...(offset === null ? {} : { offset }),
            timeout: pollSeconds,
            allowed_updates: ["message", "edited_message"],
          },
          {},
          time,
        );
        return Array.isArray(got) ? got : [];
      } catch (e) {
        if (time.late()) return null;
        throw e;
      }
    },
    async download(token, fileId, maxBytes, signal) {
      const got = await call<{ file_path?: string; file_size?: number }>(
        token,
        "getFile",
        { file_id: fileId },
        signal ? { signal } : {},
      ).catch((e) => {
        // The public server gives bots nothing over 20 MB.
        throw /file is too big/i.test(said(e)) ? new TooLarge() : e;
      });
      if ((got.file_size ?? 0) > maxBytes) throw new TooLarge();
      if (!got.file_path)
        throw new MessengerError("refused", "Telegram gave no file_path");
      const res = await request(
        token,
        `file/bot${token}/${got.file_path}`,
        {},
        within(o.fileTimeoutMs, signal),
      );
      if (!res.ok)
        throw new MessengerError(
          "unavailable",
          `Telegram answered a download with HTTP ${res.status}`,
        );
      return readCapped(res, maxBytes);
    },
  };
}

function failure(
  method: string,
  status: number,
  description: string,
  retryAfter: number | undefined,
): MessengerError {
  const why = `Telegram answered ${method} with ${status}${description ? ` ${description}` : ""}`;
  // 404 is what a token of no bot gets.
  if (status === 401 || (status === 404 && /^not found$/i.test(description)))
    return new MessengerError(
      "disconnected",
      `the bot token is refused (${why})`,
    );
  const lower = description.toLowerCase();
  // Bots write to each other only when both turned it on (Bot API 10.0).
  if (BOT_TO_BOT.some((x) => lower.includes(x)))
    return new MessengerError(
      "refused",
      `both bots must turn on Bot-to-Bot Communication Mode in @BotFather (${why})`,
    );
  if (status === 403 || NOT_STARTED.some((x) => lower.includes(x)))
    return new MessengerError(
      "window_closed",
      `they must write to the bot first (${why})`,
    );
  // 409: another program polls this bot, or it has a webhook.
  if (status === 409 || status === 429 || status >= 500)
    return new MessengerError(
      "unavailable",
      why,
      retryAfter === undefined ? {} : { retryAfterMs: retryAfter * 1000 },
    );
  return new MessengerError("refused", why);
}
