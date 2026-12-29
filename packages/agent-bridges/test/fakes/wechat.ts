/** An iLink server and its CDN for tests, on this machine: one bot in one person's WeChat. */
import type { IlinkItem } from "../../src/wechat/ilink.ts";

export const OWNER = "ann@im.wechat";
export const ACCOUNT = {
  botId: "bot-1",
  token: "wx-token",
  ownerUserId: OWNER,
};

export interface Sent {
  to: string;
  clientId: string;
  context: string;
  item: IlinkItem;
}

export function fakeWechat() {
  const state = {
    token: ACCOUNT.token,
    /** Not acknowledged yet: `at` is the cursor behind each. */
    inbox: [] as { at: number; msg: Record<string, unknown> }[],
    at: 0,
    nextId: 1,
    cursors: [] as string[],
    sent: [] as Sent[],
    typing: [] as { ticket: string; status: number }[],
    tickets: 0,
    cdn: new Map<string, Uint8Array>(),
    uploads: [] as Record<string, unknown>[],
    uploadStatus: 200,
    base: [] as unknown[],
    fail: [] as { path: string; ret?: number; status?: number }[],
    /** What the QR code's status is, in order; the last stays. */
    qr: [{ status: "wait" }] as Record<string, unknown>[],
    asked: [] as { code: string | null; host: string }[],
  };
  let wake = () => {};
  const held = (req: Request, ms: number) =>
    new Promise<void>((r) => {
      const t = setTimeout(r, ms);
      wake = () => {
        clearTimeout(t);
        r();
      };
      req.signal.addEventListener("abort", wake);
    });

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const q = url.searchParams;
    if (url.pathname === "/cdn/download") {
      const bytes = state.cdn.get(q.get("encrypted_query_param") ?? "");
      return bytes
        ? new Response(bytes.slice())
        : new Response("", { status: 404 });
    }
    if (url.pathname === "/cdn/upload") {
      if (state.uploadStatus !== 200)
        return new Response("", { status: state.uploadStatus });
      const param = `up-${state.cdn.size}`;
      state.cdn.set(param, new Uint8Array(await req.arrayBuffer()));
      return new Response("", { headers: { "x-encrypted-param": param } });
    }
    const path = url.pathname.replace("/ilink/bot/", "");
    const i = state.fail.findIndex((f) => f.path === path);
    const failing = i < 0 ? undefined : state.fail.splice(i, 1)[0];
    if (failing)
      return failing.status
        ? new Response("oops", { status: failing.status })
        : Response.json({ ret: failing.ret, errmsg: "scripted" });
    if (path === "get_bot_qrcode")
      return Response.json({
        qrcode: "qr-1",
        qrcode_img_content: "https://wechat.test/scan/qr-1",
      });
    if (path === "get_qrcode_status") {
      const code = q.get("verify_code");
      state.asked.push({
        code,
        host: req.headers.get("x-was-for") ?? url.host,
      });
      const now = state.qr[0] as Record<string, unknown>;
      if (state.qr.length > 1) state.qr.shift();
      // Nothing new to say: the question is held.
      else if (now.hold && now.said === code) await held(req, 5_000);
      now.said = code;
      return Response.json(now);
    }
    const body = (await req.json()) as Record<string, unknown>;
    state.base.push(body.base_info);
    if (req.headers.get("authorization") !== `Bearer ${state.token}`)
      return Response.json({ ret: -14, errmsg: "session timeout" });
    switch (path) {
      case "getupdates": {
        const cursor = String(body.get_updates_buf);
        state.cursors.push(cursor);
        const from = Number(cursor.replace("c", "") || 0);
        state.inbox = state.inbox.filter((x) => x.at > from);
        if (!state.inbox.length) await held(req, 5_000);
        return Response.json({
          ret: 0,
          msgs: state.inbox.map((x) => x.msg),
          get_updates_buf: `c${state.at}`,
        });
      }
      case "sendmessage": {
        const m = body.msg as {
          to_user_id: string;
          client_id: string;
          context_token: string;
          item_list: [IlinkItem];
        };
        state.sent.push({
          to: m.to_user_id,
          clientId: m.client_id,
          context: m.context_token,
          item: m.item_list[0],
        });
        return Response.json({ ret: 0 });
      }
      case "getconfig":
        return Response.json({ ret: 0, typing_ticket: `t${++state.tickets}` });
      case "sendtyping":
        state.typing.push({
          ticket: String(body.typing_ticket),
          status: Number(body.status),
        });
        return Response.json({ ret: 0 });
      case "getuploadurl":
        state.uploads.push(body);
        return Response.json({ ret: 0, upload_param: "p" });
      default:
        return new Response("", { status: 404 });
    }
  }

  const server = Bun.serve({ port: 0, idleTimeout: 60, fetch: handle });
  const url = `http://localhost:${server.port}`;
  return {
    state,
    url,
    cdn: `${url}/cdn`,
    account: { ...ACCOUNT, baseUrl: url },
    wake: () => wake(),
    say(items: string | IlinkItem[], more: Record<string, unknown> = {}) {
      const n = state.nextId++;
      state.inbox.push({
        at: ++state.at,
        msg: {
          message_id: n,
          from_user_id: OWNER,
          message_type: 1,
          context_token: `ctx-${n}`,
          create_time_ms: Date.now(),
          item_list:
            typeof items === "string"
              ? [{ type: 1, text_item: { text: items } }]
              : items,
          ...more,
        },
      });
      wake();
      return String(n);
    },
    close: () => server.stop(true),
  };
}
