/**
 * Tencent's iLink bot API, which puts a bot in someone's personal WeChat:
 * HTTPS and JSON, only outward. As documented with the official client
 * (https://github.com/Tencent/openclaw-weixin, docs/protocol.md, MIT).
 *
 * - Sign-in: `get_bot_qrcode` gives a QR code, `get_qrcode_status` says what
 *   became of it, last the bot's token and who scanned it.
 * - In: `getupdates` with the cursor of the last answer (a long poll).
 * - Out: `sendmessage` with the `context_token` of their last message.
 * - Code -14, wherever: the sign-in no longer holds.
 * - The bytes of a file are on a CDN, AES-128-ECB encrypted, each with its key.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import { MessengerError, said } from "../messenger/error.ts";
import { readCapped, TooLarge } from "../messenger/files.ts";
import { type Fetch, within } from "../messenger/session.ts";

/** The generation of the protocol spoken here, as the official client numbers it. */
const VERSION = "2.4.8";
/** The same as 0x00MMNNPP. */
const VERSION_CODE = String((2 << 16) | (4 << 8) | 8);

/** A bot in someone's WeChat, from `wechatLogin`. The token is a secret. Plain JSON, for the host to keep. */
export interface WechatAccount {
  botId: string;
  token: string;
  /** The API server this account is on. */
  baseUrl: string;
  /** Who scanned the code: the one person the bot talks with. */
  ownerUserId: string;
}

/** proto CDNMedia. */
export interface CdnMedia {
  encrypt_query_param?: string;
  /** base64 of the 16 bytes, or of their 32 hex digits. */
  aes_key?: string;
  encrypt_type?: number;
  full_url?: string;
}

export interface IlinkItem {
  /** 1 text, 2 image, 3 voice, 4 file, 5 video. */
  type?: number;
  text_item?: { text?: string };
  /** `aeskey` (hex) goes before `media.aes_key`; `mid_size`: encrypted bytes. */
  image_item?: { media?: CdnMedia; aeskey?: string; mid_size?: number };
  /** `text`: what WeChat heard. */
  voice_item?: { text?: string; media?: CdnMedia };
  /** `len`: bytes before encryption, as text. */
  file_item?: { media?: CdnMedia; file_name?: string; len?: string };
  video_item?: { media?: CdnMedia; video_size?: number };
  ref_msg?: {
    title?: string;
    message_item?: { text_item?: { text?: string } };
  };
}

export interface IlinkMessage {
  message_id?: number | string;
  client_id?: string;
  from_user_id?: string;
  create_time_ms?: number;
  /** 2: the bot's own. */
  message_type?: number;
  context_token?: string;
  item_list?: IlinkItem[];
}

interface Reply {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  [key: string]: unknown;
}

export interface IlinkOptions {
  fetch: Fetch;
  cdnUrl: string;
  botAgent: string;
  timeoutMs: number;
  fileTimeoutMs: number;
}

const under = (base: string, path: string) =>
  `${base.replace(/\/+$/, "")}/${path}`;
const text = (x: unknown) => (typeof x === "string" ? x.trim() : "");

export type Ilink = ReturnType<typeof ilink>;

export function ilink(o: IlinkOptions) {
  const headers = (token?: string): Record<string, string> => ({
    "content-type": "application/json",
    AuthorizationType: "ilink_bot_token",
    "X-WECHAT-UIN": Buffer.from(
      String(randomBytes(4).readUInt32BE(0)),
    ).toString("base64"),
    "iLink-App-Id": "bot",
    "iLink-App-ClientVersion": VERSION_CODE,
    ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
  });

  const away = (e: unknown) =>
    e instanceof MessengerError
      ? e
      : new MessengerError(
          "unavailable",
          `WeChat cannot be reached: ${said(e)}`,
        );

  async function ask(
    url: string,
    init: RequestInit,
    time = within(o.timeoutMs),
  ): Promise<Reply> {
    try {
      const res = await o.fetch(
        new Request(url, { ...init, signal: time.signal }),
      );
      const body = await res.text();
      if (!res.ok)
        throw new Error(`HTTP ${res.status} ${body.slice(0, 200)}`.trim());
      return JSON.parse(body) as Reply;
    } catch (e) {
      throw away(e);
    }
  }

  async function post(
    account: WechatAccount,
    path: string,
    body: Record<string, unknown>,
    time?: ReturnType<typeof within>,
  ): Promise<Reply> {
    const reply = await ask(
      under(account.baseUrl, `ilink/bot/${path}`),
      {
        method: "POST",
        headers: headers(account.token),
        body: JSON.stringify({
          ...body,
          base_info: { channel_version: VERSION, bot_agent: o.botAgent },
        }),
      },
      time,
    );
    const code = reply.ret || reply.errcode || 0;
    const why = `${path} answered ${code}${reply.errmsg ? ` ${reply.errmsg}` : ""}`;
    if (code === -14)
      throw new MessengerError(
        "disconnected",
        `the WeChat sign-in no longer holds (${why})`,
      );
    // iLink does not say which of its codes are for good.
    if (code !== 0) throw new MessengerError("unavailable", why);
    return reply;
  }

  return {
    async qrcode(base: string) {
      const reply = await ask(
        under(base, "ilink/bot/get_bot_qrcode?bot_type=3"),
        {
          method: "POST",
          headers: headers(),
          body: JSON.stringify({ local_token_list: [] }),
        },
      );
      if (!text(reply.qrcode))
        throw new MessengerError(
          "unavailable",
          `WeChat gave no QR code${reply.errmsg ? ` (${reply.errmsg})` : ""}`,
        );
      return {
        qrcode: text(reply.qrcode),
        content: text(reply.qrcode_img_content),
      };
    },

    /** Null: no answer. */
    async qrStatus(
      base: string,
      qrcode: string,
      code: string | null,
      time: ReturnType<typeof within>,
    ): Promise<(Reply & { status: string }) | null> {
      const q = new URLSearchParams({ qrcode });
      if (code !== null) q.set("verify_code", code);
      try {
        const reply = await ask(
          under(base, `ilink/bot/get_qrcode_status?${q}`),
          {
            headers: {
              "iLink-App-Id": "bot",
              "iLink-App-ClientVersion": VERSION_CODE,
            },
          },
          time,
        );
        return { ...reply, status: text(reply.status) || "wait" };
      } catch {
        return null;
      }
    },

    /** Null when nothing came in time. */
    async updates(
      account: WechatAccount,
      cursor: string,
      ms: number,
      signal: AbortSignal,
    ): Promise<{ msgs: IlinkMessage[]; cursor: string } | null> {
      const time = within(ms, signal);
      try {
        const reply = await post(
          account,
          "getupdates",
          { get_updates_buf: cursor },
          time,
        );
        return {
          msgs: Array.isArray(reply.msgs) ? (reply.msgs as IlinkMessage[]) : [],
          cursor: text(reply.get_updates_buf),
        };
      } catch (e) {
        if (time.late()) return null;
        throw e;
      }
    },

    async send(
      account: WechatAccount,
      contextToken: string,
      item: IlinkItem,
      clientId: string,
    ) {
      await post(account, "sendmessage", {
        msg: {
          from_user_id: "",
          to_user_id: account.ownerUserId,
          client_id: clientId,
          message_type: 2,
          message_state: 2,
          context_token: contextToken,
          item_list: [item],
        },
      });
    },

    async typingTicket(account: WechatAccount, contextToken: string) {
      const reply = await post(account, "getconfig", {
        ilink_user_id: account.ownerUserId,
        context_token: contextToken,
      });
      return text(reply.typing_ticket) || null;
    },

    async typing(account: WechatAccount, ticket: string, on: boolean) {
      await post(account, "sendtyping", {
        ilink_user_id: account.ownerUserId,
        typing_ticket: ticket,
        status: on ? 1 : 2,
      });
    },

    async download(
      media: CdnMedia,
      options: { hexKey?: string; maxBytes: number; signal?: AbortSignal },
    ): Promise<Uint8Array> {
      const url =
        media.full_url ||
        (media.encrypt_query_param
          ? `${o.cdnUrl}/download?encrypted_query_param=${encodeURIComponent(media.encrypt_query_param)}`
          : null);
      if (!url) throw new Error("the item says nowhere its bytes are");
      const key = options.hexKey
        ? parseHexKey(options.hexKey)
        : media.aes_key
          ? parseAesKey(media.aes_key)
          : null;
      const res = await o.fetch(
        new Request(url, {
          signal: within(o.fileTimeoutMs, options.signal).signal,
        }),
      );
      if (!res.ok) throw new Error(`the CDN answered HTTP ${res.status}`);
      // Encrypted it is up to a block longer.
      const bytes = await readCapped(res, options.maxBytes + 16);
      const plain = key ? decrypt(bytes, key) : bytes;
      if (plain.length > options.maxBytes) throw new TooLarge();
      return plain;
    },

    async upload(
      account: WechatAccount,
      bytes: Uint8Array,
      kind: "image" | "file",
    ): Promise<{ media: CdnMedia; encrypted: number }> {
      const key = randomBytes(16);
      const filekey = randomBytes(16).toString("hex");
      const sealed = encrypt(bytes, key);
      const reply = await post(account, "getuploadurl", {
        filekey,
        media_type: kind === "image" ? 1 : 3,
        to_user_id: account.ownerUserId,
        rawsize: bytes.length,
        rawfilemd5: createHash("md5").update(bytes).digest("hex"),
        filesize: sealed.length,
        no_need_thumb: true,
        aeskey: key.toString("hex"),
      });
      const param = text(reply.upload_param);
      const url =
        text(reply.upload_full_url) ||
        (param
          ? `${o.cdnUrl}/upload?encrypted_query_param=${encodeURIComponent(param)}&filekey=${filekey}`
          : "");
      if (!url)
        throw new MessengerError(
          "refused",
          "WeChat gave no place to upload to",
        );
      let res: Response;
      try {
        res = await o.fetch(
          new Request(url, {
            method: "POST",
            headers: { "content-type": "application/octet-stream" },
            body: sealed,
            signal: within(o.fileTimeoutMs).signal,
          }),
        );
      } catch (e) {
        throw away(e);
      }
      const param_ = res.headers.get("x-encrypted-param");
      if (res.status !== 200 || !param_)
        throw new MessengerError(
          res.status >= 500 ? "unavailable" : "refused",
          `the CDN answered an upload with HTTP ${res.status} ${res.headers.get("x-error-message") ?? ""}`.trim(),
        );
      return {
        media: {
          encrypt_query_param: param_,
          // Of the hex digits, as the official client sends it.
          aes_key: Buffer.from(key.toString("hex")).toString("base64"),
          encrypt_type: 1,
        },
        encrypted: sealed.length,
      };
    },
  };
}

/** AES-128-ECB with PKCS#7 padding: the CDN's choice, not ours. */
export function encrypt(plain: Uint8Array, key: Uint8Array) {
  const c = createCipheriv("aes-128-ecb", key, null);
  return new Uint8Array(Buffer.concat([c.update(plain), c.final()]));
}

export function decrypt(sealed: Uint8Array, key: Uint8Array) {
  const d = createDecipheriv("aes-128-ecb", key, null);
  return new Uint8Array(Buffer.concat([d.update(sealed), d.final()]));
}

function parseHexKey(hex: string): Uint8Array {
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw new Error("not a 16-byte key");
  return new Uint8Array(Buffer.from(hex, "hex"));
}

/** `CDNMedia.aes_key`: base64 of the key, or of its hex digits. */
export function parseAesKey(base64: string): Uint8Array {
  const raw = Buffer.from(base64, "base64");
  return raw.length === 16
    ? new Uint8Array(raw)
    : parseHexKey(raw.toString("latin1"));
}
