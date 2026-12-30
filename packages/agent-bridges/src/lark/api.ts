/**
 * The open platform of Feishu and Lark (https://open.feishu.cn/document,
 * https://open.larksuite.com/document), as far as the bridge needs it: the
 * app's token, the bot, messages and their files.
 */

import { MessengerError, said } from "../messenger/error.ts";
import { readCapped, TooLarge } from "../messenger/files.ts";
import { type Fetch, within } from "../messenger/session.ts";

/** An app of one's own (企业自建应用) with its bot turned on: what the developer console shows. */
export interface LarkAccount {
  appId: string;
  appSecret: string;
  /** Whose platform it is on: Feishu's (China) or Lark's. Default `feishu`. */
  region?: "feishu" | "lark";
}

export interface LarkMessage {
  message_id: string;
  root_id?: string;
  parent_id?: string;
  thread_id?: string;
  /** Epoch milliseconds, as a string. */
  create_time?: string;
  chat_id: string;
  chat_type?: string;
  message_type: string;
  /** JSON, by `message_type`. */
  content: string;
  mentions?: { key: string; name?: string; id?: { open_id?: string } }[];
}

export interface LarkReceived {
  sender: {
    sender_id?: { open_id?: string };
    sender_type?: string;
  };
  message: LarkMessage;
}

export interface LarkRead {
  reader: { reader_id?: { open_id?: string } };
  message_id_list?: string[];
}

/** A button of a card was pressed (`card.action.trigger`). */
export interface LarkCardAction {
  operator?: { open_id?: string };
  action?: { value?: unknown };
  context?: { open_message_id?: string; open_chat_id?: string };
}

/** A message was taken back (`im.message.recalled_v1`). */
export interface LarkRecalled {
  message_id?: string;
  chat_id?: string;
}

/** `im.chat.member.bot.added_v1`: the bot was added to a group, by whom. */
export interface LarkBotAdded {
  chat_id?: string;
  operator_id?: { open_id?: string };
  name?: string;
}

/** One message, as `GET /im/v1/messages/:id` gives it. */
export interface LarkStored {
  message_id?: string;
  msg_type?: string;
  deleted?: boolean;
  body?: { content?: string };
  mentions?: { key: string; name?: string; id?: string }[];
  /** In a forward: the message it is in. */
  upper_message_id?: string;
  /** Milliseconds, as a string. */
  create_time?: string;
  /** `name` where asked for (`with_sender_name`). */
  sender?: { id?: string; sender_type?: string; name?: string };
}

/** What a request of the platform says besides its data. */
interface Reply {
  code?: number;
  msg?: string;
  data?: unknown;
}

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** The app's token is no good (any more): asked for anew, once. */
const TOKEN_REFUSED = new Set([99991661, 99991663, 99991664, 99991665]);
/** Too many requests. */
const SLOW_DOWN = new Set([99991400, 11232, 230020]);
/** A token is asked for anew this long before it ends. */
const TOKEN_MARGIN_MS = 5 * 60_000;

export interface LarkApi {
  /** Rejects `disconnected` when the app's id or secret is refused. */
  token(account: LarkAccount, signal?: AbortSignal): Promise<string>;
  /** A request with the app's token: its `data`, or all it answered where it has none (`/bot/v3/info`). */
  call<T>(
    account: LarkAccount,
    method: Method,
    path: string,
    body?: Record<string, unknown> | FormData,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T>;
  /** A file of a message that came. */
  download(
    account: LarkAccount,
    message: string,
    key: string,
    type: "image" | "file",
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; mediaType?: string }>;
  /** Where the long connection is (`ws.ts`), with what the platform says of it. */
  endpoint(
    account: LarkAccount,
    signal?: AbortSignal,
  ): Promise<{ url: string; pingMs: number | null }>;
  /** The base of the platform the account is on. */
  baseOf(account: LarkAccount): string;
}

export function larkApi(o: {
  baseUrl: { feishu: string; lark: string };
  fetch: Fetch;
  timeoutMs: number;
  fileTimeoutMs: number;
  now?: () => number;
}): LarkApi {
  const now = o.now ?? Date.now;
  const baseOf = (a: LarkAccount) =>
    o.baseUrl[a.region ?? "feishu"].replace(/\/+$/, "");
  /** The secret is in bodies only, but a gateway may quote one. */
  const hush = (a: LarkAccount, text: string) =>
    a.appSecret ? text.replaceAll(a.appSecret, "<secret>") : text;
  const tokens = new Map<string, { token: string; until: number }>();
  const keyOf = (a: LarkAccount) =>
    `${a.region ?? "feishu"}\n${a.appId}\n${a.appSecret}`;

  async function request(
    a: LarkAccount,
    path: string,
    init: RequestInit,
    time: ReturnType<typeof within>,
  ): Promise<Response> {
    try {
      return await o.fetch(
        new Request(`${baseOf(a)}${path}`, { ...init, signal: time.signal }),
      );
    } catch (e) {
      throw new MessengerError(
        "unavailable",
        `${platform(a)} cannot be reached: ${hush(a, said(e))}`,
      );
    }
  }

  async function replyOf(
    a: LarkAccount,
    what: string,
    res: Response,
  ): Promise<Reply> {
    const reply = (await res.json().catch(() => null)) as Reply | null;
    if (reply && typeof reply === "object") return reply;
    throw new MessengerError(
      res.status >= 400 && res.status < 500 && res.status !== 429
        ? "refused"
        : "unavailable",
      `${platform(a)} answered ${what} with HTTP ${res.status} and no JSON`,
    );
  }

  async function token(a: LarkAccount, signal?: AbortSignal) {
    const kept = tokens.get(keyOf(a));
    if (kept && kept.until - TOKEN_MARGIN_MS > now()) return kept.token;
    const path = "/open-apis/auth/v3/tenant_access_token/internal";
    const res = await request(
      a,
      path,
      {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ app_id: a.appId, app_secret: a.appSecret }),
      },
      within(o.timeoutMs, signal),
    );
    const reply = (await replyOf(a, "the app's token", res)) as Reply & {
      tenant_access_token?: string;
      expire?: number;
    };
    if (reply.code === 0 && reply.tenant_access_token) {
      tokens.set(keyOf(a), {
        token: reply.tenant_access_token,
        until: now() + (reply.expire ?? 7_200) * 1000,
      });
      return reply.tenant_access_token;
    }
    const why = `${platform(a)} answered the app's token with ${reply.code ?? res.status}${reply.msg ? ` ${hush(a, reply.msg)}` : ""}`;
    if (
      res.status >= 500 ||
      res.status === 429 ||
      SLOW_DOWN.has(reply.code ?? 0)
    )
      throw new MessengerError("unavailable", why);
    throw new MessengerError(
      "disconnected",
      `the app's id or secret is refused (${why})`,
    );
  }

  async function call<T>(
    a: LarkAccount,
    method: Method,
    path: string,
    body?: Record<string, unknown> | FormData,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
    again = true,
  ): Promise<T> {
    const bearer = await token(a, options.signal);
    const form = body instanceof FormData;
    const res = await request(
      a,
      path,
      {
        method,
        headers: {
          authorization: `Bearer ${bearer}`,
          ...(body && !form
            ? { "content-type": "application/json; charset=utf-8" }
            : {}),
        },
        ...(body ? { body: form ? body : JSON.stringify(body) } : {}),
      },
      within(options.timeoutMs ?? o.timeoutMs, options.signal),
    );
    const what = `${method} ${path.split("?")[0]}`;
    const reply = await replyOf(a, what, res);
    if (reply.code === 0) return (reply.data ?? reply) as T;
    if (TOKEN_REFUSED.has(reply.code ?? 0)) {
      tokens.delete(keyOf(a));
      if (again) return call(a, method, path, body, options, false);
    }
    throw failure(
      platform(a),
      what,
      res,
      reply.code ?? res.status,
      hush(a, reply.msg ?? ""),
    );
  }

  return {
    token,
    call,
    baseOf,
    async download(a, message, key, type, maxBytes, signal) {
      const path = `/open-apis/im/v1/messages/${encodeURIComponent(message)}/resources/${encodeURIComponent(key)}?type=${type}`;
      const bearer = await token(a, signal);
      const res = await request(
        a,
        path,
        { headers: { authorization: `Bearer ${bearer}` } },
        within(o.fileTimeoutMs, signal),
      );
      const type_ = res.headers.get("content-type") ?? "";
      if (!res.ok || type_.startsWith("application/json")) {
        const reply = await replyOf(a, "a download", res);
        // Larger than the platform gives out (100 MB).
        if (reply.code === 234037) throw new TooLarge();
        throw failure(
          platform(a),
          "a download",
          res,
          reply.code ?? res.status,
          hush(a, reply.msg ?? ""),
        );
      }
      const bytes = await readCapped(res, maxBytes);
      return { bytes, ...(type_ ? { mediaType: type_.split(";")[0] } : {}) };
    },
    async endpoint(a, signal) {
      const res = await request(
        a,
        "/callback/ws/endpoint",
        {
          method: "POST",
          headers: { "content-type": "application/json", locale: "zh" },
          body: JSON.stringify({ AppID: a.appId, AppSecret: a.appSecret }),
        },
        within(o.timeoutMs, signal),
      );
      const reply = (await replyOf(a, "the long connection", res)) as Reply & {
        data?: { URL?: string; ClientConfig?: { PingInterval?: number } };
      };
      const url = reply.data?.URL;
      if (reply.code === 0 && url) {
        const ping = reply.data?.ClientConfig?.PingInterval;
        return { url, pingMs: ping ? ping * 1000 : null };
      }
      const why = `${platform(a)} answered the long connection with ${reply.code ?? res.status}${reply.msg ? ` ${hush(a, reply.msg)}` : ""}`;
      // 1: busy; 1000040343: its own trouble; 1000040350: too many connections, which go away.
      if (
        res.status >= 500 ||
        reply.code === 1 ||
        reply.code === 1000040343 ||
        reply.code === 1000040350
      )
        throw new MessengerError("unavailable", why);
      // 403: no long connection for this app; 514: its id or secret is refused.
      throw new MessengerError(
        "disconnected",
        `the app cannot be connected (${why})`,
      );
    },
  };
}

export const platform = (a: LarkAccount) =>
  a.region === "lark" ? "Lark" : "Feishu";

function failure(
  name: string,
  what: string,
  res: Response,
  code: number,
  msg: string,
): MessengerError {
  const why = `${name} answered ${what} with ${code}${msg ? ` ${msg}` : ""}`;
  if (TOKEN_REFUSED.has(code))
    return new MessengerError(
      "disconnected",
      `the app's token is refused (${why})`,
    );
  if (res.status === 429 || SLOW_DOWN.has(code)) {
    const reset = Number(res.headers.get("x-ogw-ratelimit-reset"));
    return new MessengerError(
      "unavailable",
      why,
      reset > 0 ? { retryAfterMs: reset * 1000 } : {},
    );
  }
  if (res.status >= 500) return new MessengerError("unavailable", why);
  return new MessengerError("refused", why);
}
