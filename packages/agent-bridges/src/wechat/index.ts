/**
 * A bot in someone's personal WeChat as a bridge, over Tencent's iLink bot
 * API (`ilink.ts`) with long polling.
 *
 * - It talks with one person: who scanned the QR code (`wechatLogin`). The
 *   chat is their user id there, and as an author they are `wechat:<user id>`.
 * - The bot can only answer: it needs what came with their last message, for
 *   a while (`windowMs`). There is no `open`. That is a token: it is kept
 *   over a restart only in `BridgePort.secrets`, where the host has it.
 * - Nothing sent can be changed or taken back: no `edit`, no `retract`.
 */

import { createHash } from "node:crypto";
import type { Attachment } from "@rien7/agent-inbox";
import type { Bridge, BridgeKv, BridgePort } from "@rien7/agent-inbox/bridges";
import { bridgesDefaults } from "../defaults.ts";
import { isRefusal, MessengerError } from "../messenger/error.ts";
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
  quoted,
} from "../messenger/text.ts";
import {
  type CdnMedia,
  type IlinkItem,
  type IlinkMessage,
  ilink,
  type WechatAccount,
} from "./ilink.ts";

export { bridgesDefaults } from "../defaults.ts";
export type { WechatAccount } from "./ilink.ts";
export * from "./login.ts";

export interface WechatBridgeOptions {
  /** The bridge's id here (`Binding.bridge`). Default: `wechat`. */
  id?: string;
  /** From `wechatLogin`. Null: nobody signed in yet (`use` gives it one). */
  account: WechatAccount | null;
  files?: MessengerFiles;
  /** Default: `messengerText`, in English. */
  text?: Partial<MessengerText>;
  /** What is written here, as WeChat shows it (as it is, without markup). Must not make it longer. Default: `plainText`. */
  format?: (text: string) => string;
  /** Default: bridgesDefaults.wechat.windowMs. */
  windowMs?: number;
  /** Default: bridgesDefaults.wechat.maxChars. */
  maxChars?: number;
  /** Default: bridgesDefaults.wechat.cdnUrl. */
  cdnUrl?: string;
  /** Default: bridgesDefaults.wechat.botAgent. */
  botAgent?: string;
  fetch?: Fetch;
  /** Default: bridgesDefaults.wechat.pollTimeoutMs. */
  pollTimeoutMs?: number;
  /** Default: bridgesDefaults.wechat.typingMs. */
  typingMs?: number;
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
  /** Whether the sign-in holds has changed: at `expired` they have to scan a new code. */
  onSession?: (state: SessionState, problem: string | null) => void;
  /** Something went on without a part of it: a file that could not be fetched, kept, read or sent. */
  onError?: (error: unknown) => void;
}

export interface WechatBridge extends Bridge {
  readonly session: SessionState;
  /** Another account, the same signed in again, or null for none. Takes effect at once, connected or not. */
  use(account: WechatAccount | null): void;
}

/** The cursor of the last answer. */
const PLACE = "place";
/** What answers need of their last message: a token, so it goes to `secrets` and nowhere else. */
const CONTEXT = "context";

/** Whose something is: neither goes over to another account, or another person on the same one. */
const ownerOf = (a: WechatAccount) => `${a.botId}\n${a.ownerUserId}`;

interface Context {
  of: string;
  token: string;
  at: number;
}
const isContext = (v: unknown): v is Context => {
  const c = v as Partial<Context> | null | undefined;
  return (
    typeof c?.of === "string" &&
    typeof c.token === "string" &&
    typeof c.at === "number"
  );
};

export function wechatBridge(options: WechatBridgeOptions): WechatBridge {
  const id = options.id ?? "wechat";
  const d = { ...bridgesDefaults.messenger, ...bridgesDefaults.wechat };
  const maxChars = options.maxChars ?? d.maxChars;
  const maxFileBytes = options.maxFileBytes ?? d.maxFileBytes;
  const windowMs = options.windowMs ?? d.windowMs;
  const typingMs = options.typingMs ?? d.typingMs;
  const text: MessengerText = { ...messengerText, ...options.text };
  const format = options.format ?? plainText;
  const { files } = options;
  const onError = told(options.onError);
  const api = ilink({
    fetch: options.fetch ?? ((r) => fetch(r)),
    cdnUrl: (options.cdnUrl ?? d.cdnUrl).replace(/\/+$/, ""),
    botAgent: options.botAgent ?? d.botAgent,
    timeoutMs: options.timeoutMs ?? d.timeoutMs,
    fileTimeoutMs: options.fileTimeoutMs ?? d.fileTimeoutMs,
  });
  const live = session<WechatAccount>({
    account: options.account,
    expiredPauseMs: options.expiredPauseMs ?? d.expiredPauseMs,
    emptyPollGapMs: options.emptyPollGapMs ?? d.emptyPollGapMs,
    onSession: options.onSession,
    poll,
  });

  // ------------------------------------------------------------------ in

  let context: Context | null = null;

  /** A place for secrets that fails is told of. It costs no message: the context is in memory. */
  async function keepContext(secrets: BridgeKv | undefined) {
    try {
      await secrets?.set(CONTEXT, context);
    } catch (e) {
      onError(e);
    }
  }
  async function keptContext(): Promise<Context | null> {
    try {
      const kept = await live.secrets()?.get(CONTEXT);
      return isContext(kept) ? kept : null;
    } catch (e) {
      onError(e);
      return null;
    }
  }
  /** An earlier version kept it in `kv`, readable there: it moves, or is used from memory, and goes. */
  async function takeOver(port: BridgePort) {
    const old = await port.kv.get(CONTEXT);
    if (old === undefined) return;
    if (isContext(old)) {
      context ??= old;
      try {
        if ((await port.secrets?.get(CONTEXT)) === undefined)
          await port.secrets?.set(CONTEXT, old);
      } catch (e) {
        // It stays for the next time.
        onError(e);
        return;
      }
    }
    await port.kv.set(CONTEXT, undefined);
  }

  async function poll(
    account: WechatAccount,
    port: BridgePort,
    signal: AbortSignal,
  ) {
    const of = ownerOf(account);
    const place = (await port.kv.get(PLACE)) as
      | { of: string; cursor: string }
      | undefined;
    const cursor =
      place?.of === of && typeof place.cursor === "string" ? place.cursor : "";
    const got = await api.updates(
      account,
      cursor,
      options.pollTimeoutMs ?? d.pollTimeoutMs,
      signal,
    );
    if (!got) return 0;
    // The cursor is of all of them: given up on the way, they all come again.
    for (const msg of got.msgs)
      if (signal.aborted || !(await take(account, msg, port, signal)))
        return got.msgs.length;
    if (got.cursor && got.cursor !== cursor)
      await port.kv.set(PLACE, { of, cursor: got.cursor });
    return got.msgs.length;
  }

  /** False: it was given up on the way, and comes again. */
  async function take(
    account: WechatAccount,
    msg: IlinkMessage,
    port: BridgePort,
    signal: AbortSignal,
  ): Promise<boolean> {
    const chat = msg.from_user_id ?? "";
    // The bot's own come back too.
    if (msg.message_type === 2 || chat !== account.ownerUserId) return true;
    const at = Math.min(msg.create_time_ms || Date.now(), Date.now());
    if (msg.context_token) {
      context = { of: ownerOf(account), token: msg.context_token, at };
      await keepContext(port.secrets);
    }
    const externalId = String(
      msg.message_id ??
        msg.client_id ??
        createHash("sha256").update(JSON.stringify(msg)).digest("hex"),
    );
    const from = `wechat:${chat}`;
    const items = msg.item_list ?? [];
    const found = new Map<IlinkItem, InboundFile>();
    for (const [i, item] of items.entries()) {
      const f = fileOf(item);
      if (f)
        found.set(item, {
          key: `wechat:${account.botId}:${externalId}:${i}`,
          kind: f.kind,
          name: f.name,
          ...(f.size === undefined ? {} : { size: f.size }),
          from,
          chat,
          bytes: () =>
            api.download(f.media, {
              ...(f.hexKey === undefined ? {} : { hexKey: f.hexKey }),
              maxBytes: maxFileBytes,
              signal,
            }),
        });
    }
    const { attachments, notes } = await takeFiles([...found.values()], {
      save: files?.save,
      text,
      maxBytes: maxFileBytes,
      signal,
      onError,
    });
    // Given up in the middle of a file: that is no reason to go without it.
    if (signal.aborted) return false;

    const out: (string | null | undefined)[] = [];
    for (const item of items) {
      const quote =
        item.ref_msg?.message_item?.text_item?.text ?? item.ref_msg?.title;
      if (quote) out.push(text.quote(quoted(quote)));
      const file = found.get(item);
      if (file) out.push(notes.get(file));
      else if (item.type === 1) out.push(item.text_item?.text);
      else if (item.type === 3)
        out.push(text.voice(item.voice_item?.text || null));
      else if (item.type) out.push(text.other());
    }
    const body = out.filter(Boolean).join("\n").trim();
    if (body || attachments.length)
      await port.ingest({
        chat,
        externalId,
        author: { id: from, kind: "person" },
        at: new Date(at).toISOString(),
        body: { text: body, ...(attachments.length ? { attachments } : {}) },
      });
    return true;
  }

  // ----------------------------------------------------------------- out

  /** What is needed to write to them, or why it cannot be done. */
  async function reach(chat: string) {
    const account = live.account();
    if (!account)
      throw new MessengerError("disconnected", "nobody is signed in to WeChat");
    if (chat !== account.ownerUserId)
      throw new MessengerError(
        "disconnected",
        "another person is signed in to WeChat now",
      );
    const of = ownerOf(account);
    if (context?.of !== of) {
      if (!live.kv())
        throw new MessengerError("unavailable", "the bridge is not connected");
      const kept = await keptContext();
      if (kept?.of === of) context = kept;
    }
    if (context?.of !== of || Date.now() - context.at > windowMs)
      throw new MessengerError(
        "window_closed",
        "WeChat lets a bot answer only for a while after their last message: they must write again first",
      );
    return { account, token: context.token };
  }

  /** Does it with the account and context there are; hears when the account is refused. */
  async function to<T>(
    chat: string,
    what: (account: WechatAccount, contextToken: string) => Promise<T>,
  ): Promise<T> {
    const { account, token } = await reach(chat);
    try {
      return await what(account, token);
    } catch (e) {
      live.failed(account, e);
      throw e;
    }
  }

  async function itemOf(
    account: WechatAccount,
    a: Attachment,
  ): Promise<IlinkItem | null> {
    const file = await openFile(a, files?.open, onError);
    if (!file) return null;
    const image = /^image\/(jpeg|png|gif|webp)$/.test(file.mediaType ?? "");
    try {
      const { media, encrypted } = await api.upload(
        account,
        file.bytes,
        image ? "image" : "file",
      );
      return image
        ? { type: 2, image_item: { media, mid_size: encrypted } }
        : {
            type: 4,
            file_item: {
              media,
              file_name: a.name,
              len: String(file.bytes.length),
            },
          };
    } catch (e) {
      if (!isRefusal(e)) throw e;
      onError?.(e);
      return null;
    }
  }

  const once = onceEach();

  let ticket: { of: WechatAccount; value: string } | null = null;
  let typing: ReturnType<typeof setTimeout> | null = null;

  /** Ends "typing", if it was said. A courtesy: nothing waits for it, or fails with it. */
  function still() {
    if (!typing) return;
    clearTimeout(typing);
    typing = null;
    if (ticket && ticket.of === live.account())
      api.typing(ticket.of, ticket.value, false).catch(() => {
        ticket = null;
      });
  }

  return {
    id,
    limits: { maxChars, attachments: files?.open !== undefined },
    get session() {
      return live.state;
    },
    use: live.use,
    async connect(port, signal) {
      try {
        await takeOver(port);
        await live.connect(port, signal);
      } finally {
        still();
      }
    },
    async send(target, part, { key }) {
      // iLink gives no ids: each message has the one we chose, the same when it is tried again.
      const ours = createHash("sha256").update(key).digest("hex").slice(0, 32);
      const words = part.text ? format(part.text) || part.text : "";
      const send = (item: IlinkItem, i: number) =>
        to(target.chat, async (account, token) => {
          const clientId = i === 0 ? ours : `${ours}-${i}`;
          await api.send(account, token, item, clientId);
          return clientId;
        });
      const say = (words: string, i: number) =>
        send({ type: 1, text_item: { text: words } }, i);
      const attachments = files?.open ? (part.attachments ?? []) : [];
      const units: (() => Promise<string>)[] = [];
      if (words || !attachments.length) units.push(() => say(words, 0));
      for (const a of attachments) {
        const i = units.length;
        units.push(async () => {
          const item = await to(target.chat, (account) => itemOf(account, a));
          return item ? send(item, i) : say(text.notSent(a), i);
        });
      }
      const [first] = await once(`${target.chat}\n${key}`, units);
      still();
      return { externalId: first as string };
    },
    typingMs,
    typing: (target) =>
      to(target.chat, async (account, token) => {
        if (ticket?.of !== account) {
          const value = await api.typingTicket(account, token);
          if (value === null) return;
          ticket = { of: account, value };
        }
        try {
          await api.typing(account, ticket.value, true);
        } catch (e) {
          // It may be too old: the next time asks for another.
          ticket = null;
          throw e;
        }
        if (typing) clearTimeout(typing);
        typing = setTimeout(still, typingMs);
      }),
  };
}

function fileOf(item: IlinkItem): {
  kind: FileKind;
  name: string | null;
  media: CdnMedia;
  hexKey?: string;
  size?: number;
} | null {
  switch (item.type) {
    case 2:
      return {
        kind: "image",
        name: null,
        media: item.image_item?.media ?? {},
        ...(item.image_item?.aeskey ? { hexKey: item.image_item.aeskey } : {}),
      };
    case 4: {
      const size = Number(item.file_item?.len ?? Number.NaN);
      return {
        kind: "file",
        name: item.file_item?.file_name ?? null,
        media: item.file_item?.media ?? {},
        ...(size >= 0 ? { size } : {}),
      };
    }
    case 5:
      return { kind: "video", name: null, media: item.video_item?.media ?? {} };
    default:
      return null;
  }
}
