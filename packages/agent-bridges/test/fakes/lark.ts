/** The open platform of Feishu and Lark for tests, on this machine: one app, its long connection, what it was sent. */

import type { ServerWebSocket } from "bun";
import {
  CONTROL,
  DATA,
  decodeFrame,
  encodeFrame,
  type Frame,
  header,
} from "../../src/lark/frame.ts";

export const APP = { appId: "cli_0000000000000001", appSecret: "app-secret" };

export interface Sent {
  id: string;
  /** `open_id` or `chat_id`; for an answer, the chat of what it answers. */
  chat: string;
  type: string;
  content: Record<string, unknown>;
  /** What it says: a text's, a post's or a card's words. */
  text?: string;
  /** A card's buttons: their label and what they say when pressed. */
  buttons?: { label: string; action: unknown }[];
  uuid?: string;
  answers?: string;
  inThread?: boolean;
}

type Element = {
  tag?: string;
  text?: unknown;
  content?: string;
  behaviors?: { value?: { action?: unknown } }[];
};

/** What a message says, and a card's buttons, as a person sees them. */
export function said(type: string, content: Record<string, unknown>) {
  if (type === "text") return { text: String(content.text ?? "") };
  if (type === "post") {
    const post = content.zh_cn as { content?: Element[][] } | undefined;
    return {
      text: (post?.content ?? [])
        .map((line) => line.map((e) => String(e.text ?? "")).join(""))
        .join("\n"),
    };
  }
  if (type === "interactive") {
    const elements =
      (content.body as { elements?: Element[] } | undefined)?.elements ?? [];
    return {
      text: elements
        .filter((e) => e.tag === "markdown")
        .map((e) => e.content)
        .join("\n"),
      buttons: elements
        .filter((e) => e.tag === "button")
        .map((e) => ({
          label: String((e.text as { content?: string } | undefined)?.content),
          action: e.behaviors?.[0]?.value?.action,
        })),
    };
  }
  return {};
}

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

export function fakeLark() {
  const state = {
    secret: APP.appSecret,
    /** Each token the app was given. */
    tokens: [] as string[],
    /** The endpoint's code; 0: there is one. */
    endpointCode: 0,
    connections: 0,
    pings: 0,
    /** How many seconds it tells the client to ping. */
    pingSeconds: 120,
    sent: [] as Sent[],
    edited: [] as { id: string; text: string }[],
    /** Cards changed: what they say then, and their buttons. */
    patched: [] as {
      id: string;
      text: string;
      buttons: { label: string; action: unknown }[];
    }[],
    /** Reactions there are now, on which message. */
    reactions: [] as { id: string; message: string; emoji: string }[],
    /** Reactions taken away. */
    unreacted: [] as string[],
    /** Voice written down: how much PCM, and in what format. */
    heard: [] as { bytes: number; format: string; fileId: string }[],
    /** How often who the bot is was asked. */
    botAsked: 0,
    /** What a voice message is written down as. */
    words: "words said",
    /** Messages that came, by id: their type and content. */
    came: new Map<string, { type: string; content: Record<string, unknown> }>(),
    /** What a forward that came holds, by its id: as the platform gives it. */
    forwards: new Map<string, unknown[]>(),
    /** How many forwards were asked for. */
    forwardsRead: 0,
    deleted: [] as string[],
    uploads: [] as {
      kind: "image" | "file";
      name: string;
      type: string;
      bytes: Uint8Array;
    }[],
    /** What a message's files are, by key. */
    files: new Map<string, Uint8Array>(),
    names: new Map<string, string>([["ou_ann", "Ann Lee"]]),
    /** Groups' names, by chat id; one without is refused. */
    chats: new Map<string, string>([["oc_g", "Team"]]),
    /** How often a group's name was asked. */
    chatsAsked: 0,
    /** Answers to events: their message id and code. */
    acks: [] as { id: string; code: number }[],
    /** Answers instead of the platform, once each, by `METHOD /path` (without the query). */
    fail: [] as {
      what: RegExp;
      status: number;
      code: number;
      msg?: string;
      after?: boolean;
    }[],
  };
  const sockets = new Set<ServerWebSocket<unknown>>();
  /** Events not answered with 200: the platform sends them again, to the next connection too. */
  const pending = new Map<string, Frame[]>();
  const deliver = (
    frames: Frame[],
    to: Iterable<ServerWebSocket<unknown>> = sockets,
  ) => {
    for (const ws of to) for (const f of frames) ws.send(encodeFrame(f));
  };
  let nextMessage = 1;
  let nextEvent = 1;
  let nextKey = 1;
  const json = (body: unknown, status = 200) => Response.json(body, { status });
  const error = (status: number, code: number, msg = "") =>
    json({ code, msg }, status);
  const token = () => state.tokens.at(-1);

  async function handle(
    req: Request,
    server: Bun.Server<undefined>,
  ): Promise<Response | undefined> {
    const url = new URL(req.url);
    const path = url.pathname;
    if (path === "/ws") {
      if (server.upgrade(req, { data: undefined })) return undefined;
      return new Response("no", { status: 400 });
    }
    const what = `${req.method} ${path}`;
    const i = state.fail.findIndex((f) => f.what.test(what));
    const failing = i < 0 ? undefined : state.fail.splice(i, 1)[0];
    if (failing && !failing.after)
      return error(failing.status, failing.code, failing.msg);
    const answer = (data: unknown) =>
      failing
        ? error(failing.status, failing.code, failing.msg)
        : json({ code: 0, msg: "ok", data });

    if (path === "/open-apis/auth/v3/tenant_access_token/internal") {
      const p = (await req.json()) as { app_id?: string; app_secret?: string };
      if (p.app_id !== APP.appId || p.app_secret !== state.secret)
        return error(400, 10014, "app secret invalid");
      const t = `t-${state.tokens.length + 1}`;
      state.tokens.push(t);
      return json({ code: 0, msg: "ok", tenant_access_token: t, expire: 7200 });
    }
    if (path === "/callback/ws/endpoint") {
      const p = (await req.json()) as { AppID?: string; AppSecret?: string };
      if (p.AppID !== APP.appId || p.AppSecret !== state.secret)
        return json({ code: 514, msg: "auth failed" });
      if (state.endpointCode)
        return json({ code: state.endpointCode, msg: "no" });
      return json({
        code: 0,
        data: {
          URL: `ws://localhost:${server.port}/ws?device_id=d1&service_id=33`,
          ClientConfig: {
            PingInterval: state.pingSeconds,
            ReconnectCount: -1,
            ReconnectInterval: 120,
            ReconnectNonce: 30,
          },
        },
      });
    }
    if (req.headers.get("authorization") !== `Bearer ${token()}`)
      return error(400, 99991663, "Invalid access token for authorization");

    if (path === "/open-apis/bot/v3/info") {
      state.botAsked++;
      return json({
        code: 0,
        msg: "ok",
        bot: { open_id: "ou_bot", app_name: "Bot" },
      });
    }
    const chat = path.match(/^\/open-apis\/im\/v1\/chats\/([^/]+)$/);
    if (chat && req.method === "GET") {
      state.chatsAsked++;
      const name = state.chats.get(decodeURIComponent(chat[1] as string));
      return name
        ? answer({ name, chat_mode: "group" })
        : error(400, 232011, "operator not in chat");
    }
    const user = path.match(/^\/open-apis\/contact\/v3\/users\/([^/]+)$/);
    if (user) {
      const name = state.names.get(decodeURIComponent(user[1] as string));
      return name
        ? answer({ user: { name } })
        : error(400, 41050, "no user authority");
    }
    const resource = path.match(
      /^\/open-apis\/im\/v1\/messages\/([^/]+)\/resources\/([^/]+)$/,
    );
    if (resource) {
      const bytes = state.files.get(decodeURIComponent(resource[2] as string));
      return bytes
        ? new Response(bytes.slice(), {
            headers: { "content-type": "image/png" },
          })
        : error(400, 234003, "file not found");
    }
    if (
      what === "POST /open-apis/im/v1/images" ||
      what === "POST /open-apis/im/v1/files"
    ) {
      const form = await req.formData();
      const image = path.endsWith("images");
      const f = form.get(image ? "image" : "file") as File;
      state.uploads.push({
        kind: image ? "image" : "file",
        name: f.name,
        type: f.type,
        bytes: new Uint8Array(await f.arrayBuffer()),
      });
      const key = `${image ? "img" : "file"}_${nextKey++}`;
      return answer(image ? { image_key: key } : { file_key: key });
    }
    const post = (
      p: { msg_type: string; content: string; uuid?: string },
      more: Omit<Sent, "id" | "type" | "content" | "uuid">,
    ) => {
      const twice = p.uuid && state.sent.find((s) => s.uuid === p.uuid);
      if (twice) return answer({ message_id: twice.id });
      const content = JSON.parse(p.content) as Record<string, unknown>;
      const words = said(p.msg_type, content);
      if (words.text !== undefined && !words.text.trim() && !words.buttons)
        return error(400, 230001, "text is empty");
      const m: Sent = {
        id: `om_${nextMessage++}`,
        type: p.msg_type,
        content,
        ...words,
        ...(p.uuid ? { uuid: p.uuid } : {}),
        ...more,
      };
      state.sent.push(m);
      return answer({ message_id: m.id });
    };
    if (what === "POST /open-apis/im/v1/messages") {
      const p = (await req.json()) as {
        receive_id: string;
        msg_type: string;
        content: string;
        uuid?: string;
      };
      return post(p, { chat: p.receive_id });
    }
    const reply = path.match(/^\/open-apis\/im\/v1\/messages\/([^/]+)\/reply$/);
    if (reply && req.method === "POST") {
      const p = (await req.json()) as {
        msg_type: string;
        content: string;
        uuid?: string;
        reply_in_thread?: boolean;
      };
      const to = decodeURIComponent(reply[1] as string);
      return post(p, {
        chat: state.sent.find((s) => s.id === to)?.chat ?? "?",
        answers: to,
        ...(p.reply_in_thread ? { inThread: true } : {}),
      });
    }
    const reactions = path.match(
      /^\/open-apis\/im\/v1\/messages\/([^/]+)\/reactions(?:\/([^/]+))?$/,
    );
    if (reactions) {
      const message = decodeURIComponent(reactions[1] as string);
      if (req.method === "POST") {
        const p = (await req.json()) as {
          reaction_type?: { emoji_type?: string };
        };
        const r = {
          id: `re_${nextKey++}`,
          message,
          emoji: String(p.reaction_type?.emoji_type),
        };
        state.reactions.push(r);
        return answer({ reaction_id: r.id });
      }
      if (req.method === "DELETE") {
        const id = decodeURIComponent(reactions[2] as string);
        const i = state.reactions.findIndex(
          (r) => r.id === id && r.message === message,
        );
        if (i < 0) return error(400, 231001, "reaction not found");
        state.reactions.splice(i, 1);
        state.unreacted.push(id);
        return answer({});
      }
    }
    if (what === "POST /open-apis/speech_to_text/v1/speech/file_recognize") {
      const p = (await req.json()) as {
        speech?: { speech?: string };
        config?: { file_id?: string; format?: string };
      };
      state.heard.push({
        bytes: Buffer.from(p.speech?.speech ?? "", "base64").length,
        format: String(p.config?.format),
        fileId: String(p.config?.file_id),
      });
      return answer({ recognition_text: state.words });
    }
    const one = path.match(/^\/open-apis\/im\/v1\/messages\/([^/]+)$/);
    if (one) {
      const id = decodeURIComponent(one[1] as string);
      const m = state.sent.find((s) => s.id === id);
      if (req.method === "GET" && state.forwards.has(id)) {
        state.forwardsRead++;
        return answer({
          items: [
            {
              message_id: id,
              msg_type: "merge_forward",
              body: { content: "Merged and Forwarded Message" },
            },
            ...(state.forwards.get(id) ?? []),
          ],
        });
      }
      if (req.method === "GET") {
        const it = m
          ? { type: m.type, content: m.content }
          : state.came.get(id);
        if (!it) return error(400, 230001, "message not found");
        return answer({
          items: [
            {
              message_id: id,
              msg_type: it.type,
              deleted: state.deleted.includes(id),
              body: { content: JSON.stringify(it.content) },
            },
          ],
        });
      }
      if (req.method === "PUT") {
        const p = (await req.json()) as { msg_type: string; content: string };
        if (
          !m ||
          (m.type !== "text" && m.type !== "post") ||
          (p.msg_type !== "text" && p.msg_type !== "post")
        )
          return error(400, 230001, "this message cannot be edited");
        m.type = p.msg_type;
        m.content = JSON.parse(p.content);
        Object.assign(m, said(m.type, m.content));
        state.edited.push({ id, text: m.text ?? "" });
        return answer({});
      }
      if (req.method === "PATCH") {
        const p = (await req.json()) as { content: string };
        if (!m || m.type !== "interactive")
          return error(400, 230001, "only a card can be changed so");
        m.content = JSON.parse(p.content);
        const now = said(m.type, m.content);
        Object.assign(m, now);
        state.patched.push({
          id,
          text: now.text ?? "",
          buttons: now.buttons ?? [],
        });
        return answer({});
      }
      if (req.method === "DELETE") {
        if (!m || state.deleted.includes(id))
          return error(400, 230011, "The message has been recalled");
        state.deleted.push(id);
        return answer({});
      }
    }
    return error(404, 404, "not found");
  }

  const server: ReturnType<typeof Bun.serve> = Bun.serve({
    port: 0,
    fetch: (req) => handle(req, server),
    websocket: {
      open(ws) {
        state.connections++;
        sockets.add(ws);
        for (const frames of pending.values()) deliver(frames, [ws]);
      },
      close(ws) {
        sockets.delete(ws);
      },
      message(ws, data) {
        const f = decodeFrame(
          typeof data === "string" ? utf8.encode(data) : new Uint8Array(data),
        );
        if (f.method === CONTROL && header(f, "type") === "ping") {
          state.pings++;
          ws.send(
            encodeFrame({
              ...f,
              headers: [["type", "pong"]],
              payload: utf8.encode(
                JSON.stringify({ PingInterval: state.pingSeconds }),
              ),
            }),
          );
        } else if (f.method === DATA) {
          const code = JSON.parse(fromUtf8.decode(f.payload)).code as number;
          const id = header(f, "message_id") ?? "";
          state.acks.push({ id, code });
          if (code === 200) pending.delete(id);
        }
      },
    },
  });

  /** An event over the long connection, in `parts` frames. */
  const push = (type: string, event: unknown, parts = 1) => {
    const id = `ev_${nextEvent++}`;
    const bytes = utf8.encode(
      JSON.stringify({
        schema: "2.0",
        header: { event_id: id, event_type: type, app_id: APP.appId },
        event,
      }),
    );
    const size = Math.ceil(bytes.length / parts);
    const frames: Frame[] = [];
    for (let seq = 0; seq < parts; seq++)
      frames.push({
        seqId: BigInt(seq + 1),
        logId: 9_007_199_254_740_993n,
        service: 33,
        method: DATA,
        headers: [
          ["type", "event"],
          ["message_id", id],
          ["sum", String(parts)],
          ["seq", String(seq)],
          ["trace_id", "tr"],
        ],
        payload: bytes.slice(seq * size, (seq + 1) * size),
      });
    pending.set(id, frames);
    deliver(frames);
    return id;
  };

  return {
    state,
    url: `http://localhost:${server.port}`,
    push,
    /** Sends again what was not answered, as the platform does after a while. */
    again: () => {
      for (const frames of pending.values()) deliver(frames);
    },
    /** How many are connected now. */
    open: () => sockets.size,
    /** It goes away, as the platform does now and then. */
    drop: () => {
      for (const ws of sockets) ws.close(1000, "bye");
    },
    /**
     * Someone (`ou_ann` unless said) writes to the bot: text, or a message of
     * another type with its content. The message's id.
     */
    say(
      what: string | { type: string; content: Record<string, unknown> },
      more: {
        from?: string;
        group?: string;
        root?: string;
        parent?: string;
        thread?: string;
        senderType?: string;
        mentions?: unknown[];
        parts?: number;
      } = {},
    ) {
      const id = `om_${nextMessage++}`;
      const from = more.from ?? "ou_ann";
      const m =
        typeof what === "string"
          ? { type: "text", content: { text: what } }
          : what;
      state.came.set(id, m);
      push(
        "im.message.receive_v1",
        {
          sender: {
            sender_id: { open_id: from, union_id: "on_x" },
            sender_type: more.senderType ?? "user",
            tenant_key: "tk",
          },
          message: {
            message_id: id,
            create_time: "1790000000000",
            chat_id: more.group ?? `oc_p2p_${from}`,
            chat_type: more.group ? "group" : "p2p",
            message_type: m.type,
            content: JSON.stringify(m.content),
            ...(more.root ? { root_id: more.root } : {}),
            ...(more.parent ? { parent_id: more.parent } : {}),
            ...(more.thread ? { thread_id: more.thread } : {}),
            ...(more.mentions ? { mentions: more.mentions } : {}),
          },
        },
        more.parts,
      );
      return id;
    },
    /**
     * Someone forwards messages as one; each by its id, and in a forward of
     * its own when `upper` says which. The forward's id.
     */
    forward(
      items: {
        id: string;
        type?: string;
        content?: Record<string, unknown>;
        text?: string;
        name?: string;
        at?: number;
        upper?: string;
      }[],
      more: { group?: string } = {},
    ) {
      const id = `om_${nextMessage}`;
      state.forwards.set(
        id,
        items.map((m, i) => ({
          message_id: m.id,
          msg_type: m.type ?? "text",
          body: {
            content: JSON.stringify(m.content ?? { text: m.text ?? "" }),
          },
          create_time: String(m.at ?? 1_789_000_000_000 + i * 60_000),
          sender: {
            id: "ou_x",
            sender_type: "user",
            ...(m.name ? { name: m.name } : {}),
          },
          upper_message_id: m.upper ?? id,
        })),
      );
      return this.say(
        {
          type: "merge_forward",
          content: { content: "Merged and Forwarded Message" },
        },
        more,
      );
    },
    /** Someone (`ou_ann` unless said) presses a card's button. */
    press(message: string, action: unknown, from = "ou_ann") {
      return push("card.action.trigger", {
        operator: { open_id: from },
        action: { tag: "button", value: { action } },
        context: { open_message_id: message, open_chat_id: "oc_any" },
      });
    },
    /** A message that came is taken back by who wrote it. */
    recall(message: string) {
      return push("im.message.recalled_v1", {
        message_id: message,
        chat_id: "oc_any",
        recall_time: "1790000000001",
        recall_type: "message_owner",
      });
    },
    close: () => server.stop(true),
  };
}
