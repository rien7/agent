/** A Telegram Bot API server for tests, on this machine: one bot, its chats, what it was sent. */

export const TOKEN = "4242:secret-token";

export interface Sent {
  method: string;
  chat: string;
  id: number;
  text?: string;
  caption?: string;
  thread?: number;
  answers?: number;
  file?: { field: string; name: string; type: string; bytes: Uint8Array };
}

export function fakeTelegram() {
  const state = {
    token: TOKEN,
    updates: [] as { update_id: number; [k: string]: unknown }[],
    nextUpdate: 100,
    nextMessage: 1,
    sent: [] as Sent[],
    deleted: [] as number[],
    actions: [] as Record<string, unknown>[],
    files: new Map<string, Uint8Array>(),
    offsets: [] as (number | undefined)[],
    /** Whom `getChat` knows, by id and by @username. */
    chats: [
      {
        id: 5151,
        type: "private",
        username: "other_bot",
        first_name: "Other",
      },
    ] as Record<string, unknown>[],
    polls: 0,
    /** Answers instead of the server, once each, by method. */
    fail: [] as {
      method: string;
      status: number;
      description?: string;
      retry_after?: number;
      /** The message arrives all the same, and only the answer is lost. */
      after?: boolean;
    }[],
  };
  let wake = () => {};
  const json = (body: unknown, status = 200) => Response.json(body, { status });
  const error = (status: number, description: string, parameters?: unknown) =>
    json({ ok: false, error_code: status, description, parameters }, status);

  async function handle(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    const file = path.match(/^\/file\/bot([^/]+)\/(.+)$/);
    if (file) {
      const bytes = state.files.get(file[2] as string);
      return bytes && file[1] === state.token
        ? new Response(bytes.slice())
        : new Response("no", { status: 404 });
    }
    const [, token, method = ""] = path.match(/^\/bot([^/]+)\/(\w+)$/) ?? [];
    if (token !== state.token) return error(401, "Unauthorized");
    let p: Record<string, unknown> = {};
    let upload: Sent["file"];
    if (req.headers.get("content-type")?.startsWith("multipart/")) {
      for (const [k, v] of await req.formData())
        if (typeof v === "string") p[k] = v;
        else {
          const f = v as File;
          upload = {
            field: k,
            name: f.name,
            type: f.type,
            bytes: new Uint8Array(await f.arrayBuffer()),
          };
        }
      if (typeof p.reply_parameters === "string")
        p.reply_parameters = JSON.parse(p.reply_parameters);
    } else p = (await req.json()) as Record<string, unknown>;

    const i = state.fail.findIndex((f) => f.method === method);
    const failing = i < 0 ? undefined : state.fail.splice(i, 1)[0];
    if (failing && !failing.after)
      return error(failing.status, failing.description ?? "", {
        retry_after: failing.retry_after,
      });

    const post = (what: Partial<Sent>) => {
      const m: Sent = {
        method,
        chat: String(p.chat_id),
        id: state.nextMessage++,
        ...what,
      };
      if (p.message_thread_id !== undefined)
        m.thread = Number(p.message_thread_id);
      const answers = p.reply_parameters as { message_id: number } | undefined;
      if (answers) m.answers = answers.message_id;
      state.sent.push(m);
      return failing
        ? error(failing.status, failing.description ?? "")
        : json({ ok: true, result: { message_id: m.id } });
    };
    const target = state.sent.find((m) => m.id === Number(p.message_id));

    switch (method) {
      case "getMe":
        return json({
          ok: true,
          result: {
            id: 4242,
            is_bot: true,
            first_name: "Bot",
            username: "a_bot",
          },
        });
      case "getChat": {
        const at = String(p.chat_id);
        const chat = state.chats.find(
          (c) =>
            String(c.id) === at ||
            (typeof c.username === "string" &&
              `@${c.username}`.toLowerCase() === at.toLowerCase()),
        );
        return chat
          ? json({ ok: true, result: chat })
          : error(400, "Bad Request: chat not found");
      }
      case "getUpdates": {
        const offset = p.offset as number | undefined;
        state.offsets.push(offset);
        state.polls++;
        if (offset !== undefined)
          state.updates = state.updates.filter((u) => u.update_id >= offset);
        if (!state.updates.length)
          await new Promise<void>((r) => {
            const t = setTimeout(r, Number(p.timeout) * 1000);
            wake = () => {
              clearTimeout(t);
              r();
            };
            req.signal.addEventListener("abort", wake);
          });
        return json({ ok: true, result: state.updates });
      }
      case "sendMessage":
        if (!p.text) return error(400, "Bad Request: message text is empty");
        if (String(p.text).length > 4096)
          return error(400, "Bad Request: message is too long");
        return post({ text: String(p.text) });
      case "sendPhoto":
      case "sendDocument":
        return post({
          ...(upload ? { file: upload } : {}),
          ...(p.caption ? { caption: String(p.caption) } : {}),
        });
      case "editMessageText":
      case "editMessageCaption": {
        if (!target)
          return error(400, "Bad Request: message to edit not found");
        const field = method === "editMessageText" ? "text" : "caption";
        if (field === "text" && target.text === undefined)
          return error(
            400,
            "Bad Request: there is no text in the message to edit",
          );
        if (target[field] === p[field])
          return error(
            400,
            "Bad Request: message is not modified: specified new message content and reply markup are exactly the same",
          );
        target[field] = String(p[field]);
        return json({ ok: true, result: { message_id: target.id } });
      }
      case "deleteMessage":
        if (!target || state.deleted.includes(target.id))
          return error(400, "Bad Request: message to delete not found");
        state.deleted.push(target.id);
        return json({ ok: true, result: true });
      case "sendChatAction":
        state.actions.push(p);
        return json({ ok: true, result: true });
      case "getFile": {
        const id = String(p.file_id);
        const bytes = state.files.get(id);
        if (!bytes) return error(400, "Bad Request: file is too big");
        return json({
          ok: true,
          result: { file_path: id, file_size: bytes.length },
        });
      }
      default:
        return error(404, "Not Found");
    }
  }

  const server = Bun.serve({ port: 0, idleTimeout: 60, fetch: handle });
  const update = (what: Record<string, unknown>) => {
    state.updates.push({ update_id: state.nextUpdate++, ...what });
    wake();
  };
  const message = (
    what: Record<string, unknown>,
    from: object | number = 7,
  ) => ({
    message_id: state.nextMessage++,
    date: 1_790_000_000,
    from:
      typeof from === "number"
        ? { id: from, is_bot: false, first_name: "Ann", last_name: "Lee" }
        : from,
    chat: { id: typeof from === "number" ? from : 7, type: "private" },
    ...what,
  });
  return {
    state,
    url: `http://localhost:${server.port}`,
    update,
    /** Someone (7 unless said) writes to the bot. The message's id. */
    say(what: string | Record<string, unknown>, from?: object | number) {
      const m = message(typeof what === "string" ? { text: what } : what, from);
      update({ message: m });
      return m.message_id;
    },
    edited(id: number, what: Record<string, unknown>) {
      update({ edited_message: { ...message(what), message_id: id } });
    },
    close: () => server.stop(true),
  };
}
