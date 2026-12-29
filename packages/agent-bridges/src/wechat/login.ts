import { bridgesDefaults } from "../defaults.ts";
import { type Fetch, pause, told, within } from "../messenger/session.ts";
import { ilink, type WechatAccount } from "./ilink.ts";

export interface WechatLoginStatus {
  /**
   * - `waiting`: for someone to scan the code with their WeChat.
   * - `scanned`: they did; they confirm on the phone, or `code` is needed.
   * - `confirmed`: signed in; `WechatLogin.done` has the account.
   * - `expired`: the QR code is too old, or `problem` says why. A new login gives a new one.
   * - `failed`: `problem` says why.
   */
  state:
    | "waiting"
    | "scanned"
    | "confirmed"
    | "expired"
    | "cancelled"
    | "failed";
  /** What to draw as a QR code: an address WeChat opens when it scans it. */
  qr: string;
  issuedAt: string;
  /** WeChat shows a number on their phone, to be typed in here (`enter`). `wrong`: the last one was not it. */
  code: "needed" | "wrong" | null;
  /** `code_blocked`: too many wrong numbers. `no_account`: WeChat confirmed, and named no account. `bound_elsewhere`: this bot is with another program. */
  problem: "code_blocked" | "no_account" | "bound_elsewhere" | null;
}

export interface WechatLogin {
  readonly status: WechatLoginStatus;
  /** The number their phone shows. */
  enter(code: string): void;
  cancel(): void;
  /** The account once confirmed, for the host to keep and to give to the bridge (`use`); null when it came to nothing. Never rejects. */
  readonly done: Promise<WechatAccount | null>;
}

export interface WechatLoginOptions {
  /** Every change of `status`. A host may as well look at it when asked. */
  onStatus?: (status: WechatLoginStatus) => void;
  /** Default: bridgesDefaults.wechat.baseUrl. */
  baseUrl?: string;
  /** Default: bridgesDefaults.wechat.botAgent. */
  botAgent?: string;
  fetch?: Fetch;
  /** Default: bridgesDefaults.messenger.timeoutMs. */
  timeoutMs?: number;
  /** Default: bridgesDefaults.wechat.loginGapMs. */
  gapMs?: number;
}

/**
 * Put a bot in someone's WeChat: gives a QR code to scan, and follows what
 * becomes of it until it is confirmed, too old or cancelled. How to show it
 * is the host's. Rejects when WeChat gives no code.
 */
export async function wechatLogin(
  options: WechatLoginOptions = {},
): Promise<WechatLogin> {
  const d = bridgesDefaults.wechat;
  const home = options.baseUrl ?? d.baseUrl;
  const gapMs = options.gapMs ?? d.loginGapMs;
  const api = ilink({
    fetch: options.fetch ?? ((r) => fetch(r)),
    cdnUrl: d.cdnUrl,
    botAgent: options.botAgent ?? d.botAgent,
    timeoutMs: options.timeoutMs ?? bridgesDefaults.messenger.timeoutMs,
    fileTimeoutMs: bridgesDefaults.messenger.fileTimeoutMs,
  });
  const { qrcode, content } = await api.qrcode(home);

  let status: WechatLoginStatus = {
    state: "waiting",
    qr: content,
    issuedAt: new Date().toISOString(),
    code: null,
    problem: null,
  };
  const onStatus = told(options.onStatus);
  const become = (patch: Partial<WechatLoginStatus>) => {
    const next = { ...status, ...patch };
    if (JSON.stringify(next) === JSON.stringify(status)) return;
    status = next;
    onStatus(status);
  };
  const over = new AbortController();
  let entered: string | null = null;
  /** The question under way: given up when a number was entered, to ask with it at once. */
  let asking = new AbortController();

  async function follow(): Promise<WechatAccount | null> {
    let base = home;
    while (!over.signal.aborted) {
      const code = entered;
      asking = new AbortController();
      const r = await api.qrStatus(
        base,
        qrcode,
        code,
        within(d.pollTimeoutMs, AbortSignal.any([over.signal, asking.signal])),
      );
      if (over.signal.aborted) break;
      if (!r) {
        // No answer: a number entered is asked with again.
        if (entered === code) await pause(gapMs, over.signal);
        continue;
      }
      if (entered === code) entered = null;
      switch (r.status) {
        case "scaned":
          become({ state: "scanned", code: null });
          break;
        case "scaned_but_redirect": {
          // The account is on another server.
          const host = String(r.redirect_host ?? "");
          if (isHost(host)) base = `https://${host}`;
          become({ state: "scanned" });
          break;
        }
        case "confirmed": {
          const [token, botId, ownerUserId] = [
            r.bot_token,
            r.ilink_bot_id,
            r.ilink_user_id,
          ].map((x) => (typeof x === "string" ? x : ""));
          if (!token || !botId || !ownerUserId) {
            become({ state: "failed", code: null, problem: "no_account" });
            return null;
          }
          become({ state: "confirmed", code: null });
          return {
            botId,
            token,
            ownerUserId,
            baseUrl: server(r.baseurl, home),
          };
        }
        case "expired":
          become({ state: "expired", code: null });
          return null;
        case "verify_code_blocked":
          become({ state: "expired", code: null, problem: "code_blocked" });
          return null;
        case "binded_redirect":
          become({ state: "failed", code: null, problem: "bound_elsewhere" });
          return null;
        default:
          if (r.status.includes("need_verifycode"))
            become({
              state: "scanned",
              // Asked again without one, that the last was wrong still holds.
              code:
                code === null && status.code !== "wrong" ? "needed" : "wrong",
            });
      }
      // It holds the question while nothing happens, but not always.
      if (entered === null) await pause(gapMs, over.signal);
    }
    become({ state: "cancelled", code: null });
    return null;
  }

  const done = follow();
  return {
    get status() {
      return status;
    },
    enter(code) {
      if (status.state !== "waiting" && status.state !== "scanned") return;
      entered = code.trim();
      become({ code: null });
      asking.abort();
    },
    cancel: () => over.abort(),
    done,
  };
}

function isHost(host: string): boolean {
  try {
    return new URL(`https://${host}`).host === host.toLowerCase();
  } catch {
    return false;
  }
}

/** The account's server, which will be sent its token: over https, or where we asked. */
function server(said: unknown, home: string): string {
  try {
    const u = new URL(String(said));
    if (u.protocol === "https:" || u.origin === new URL(home).origin)
      return String(said);
  } catch {
    // None named.
  }
  return home;
}
