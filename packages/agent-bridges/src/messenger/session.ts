/**
 * Long polling with an account that may stop working: the inbound side of a
 * messenger, as `Bridge.connect` wants it.
 *
 * A failed poll ends the connection (`connect` rejects), so whoever runs the
 * bridge hears of it and waits before the next one. Nothing is lost: the
 * place in the platform is saved only behind what the inbox took.
 */

import type { BridgeKv, BridgePort } from "@rien7/agent-inbox/bridges";
import { MessengerError } from "./error.ts";

/** A request to a response: `fetch`, or a stand-in. */
export type Fetch = (request: Request) => Promise<Response>;

/**
 * - `none`: no account.
 * - `trying`: one that was not used yet.
 * - `open`: it works.
 * - `expired`: the platform refused it. It is tried again once in a while;
 *   what helps is another one (`use`).
 */
export type SessionState = "none" | "trying" | "open" | "expired";

export interface SessionOptions<A> {
  account: A | null;
  /**
   * One poll, and what it brought into the port. How many came; none: the
   * next poll may wait a little. `first`: nothing answered on this connection
   * yet, so one that can answer at once should, instead of waiting for
   * something to come: until then nobody knows whether it works.
   *
   * A poll that is one long connection calls `opened` once it is open: it
   * works from then on, though the poll goes on.
   */
  poll(
    account: A,
    port: BridgePort,
    signal: AbortSignal,
    first: boolean,
    opened: () => void,
  ): Promise<number>;
  expiredPauseMs: number;
  emptyPollGapMs: number;
  onSession?:
    | ((state: SessionState, problem: string | null) => void)
    | undefined;
}

export interface Session<A> {
  account(): A | null;
  /** Another account, or the same signed in again: a poll with the old one is dropped. */
  use(account: A | null): void;
  readonly state: SessionState;
  /** A request with `account` failed; when it was the account's fault, the session is `expired`. */
  failed(account: A, e: unknown): void;
  /** The bridge's own storage, once it was connected. */
  kv(): BridgeKv | null;
  /** Where its secrets go; null as well when the host gave no place for them. */
  secrets(): BridgeKv | null;
  connect(port: BridgePort, signal: AbortSignal): Promise<void>;
}

export function session<A>(options: SessionOptions<A>): Session<A> {
  let account = options.account;
  let state: SessionState = account === null ? "none" : "trying";
  let heldUntil = 0;
  let kv: BridgeKv | null = null;
  let secrets: BridgeKv | null = null;
  const onSession = told(options.onSession);
  /** The account the port was told of (`BridgePort.link`); undefined: none yet. */
  let linked: A | null | undefined;
  /** Aborted when the account changes. */
  let turn = new AbortController();

  const become = (next: SessionState, problem: string | null = null) => {
    if (next === state) return;
    state = next;
    onSession(next, problem);
  };
  const failed = (used: A, e: unknown) => {
    if (used !== account) return;
    if (e instanceof MessengerError && e.code === "disconnected")
      become("expired", e.message);
  };

  return {
    account: () => account,
    get state() {
      return state;
    },
    use(next) {
      account = next;
      heldUntil = 0;
      turn.abort();
      turn = new AbortController();
      become(next === null ? "none" : "trying");
    },
    failed,
    kv: () => kv,
    secrets: () => secrets,
    async connect(port, signal) {
      kv = port.kv;
      secrets = port.secrets ?? null;
      let first = true;
      while (!signal.aborted) {
        const changed = turn.signal;
        const either = AbortSignal.any([signal, changed]);
        const used = account;
        if (used !== linked) {
          linked = used;
          first = true;
          if (used !== null) port.link?.("connecting");
        }
        if (used === null) {
          // Each connection begins as `connecting`: not without an account.
          port.link?.("idle");
          await pause(null, either);
          continue;
        }
        const held = heldUntil - Date.now();
        if (held > 0) {
          port.link?.("down", heldUntil);
          await pause(held, either);
          continue;
        }
        const asked = Date.now();
        const opened = () => {
          if (either.aborted) return;
          become("open");
          first = false;
          port.link?.("connected");
        };
        let came: number;
        try {
          came = await options.poll(used, port, either, first, opened);
        } catch (e) {
          if (signal.aborted) return;
          if (changed.aborted) continue;
          failed(used, e);
          if (e instanceof MessengerError)
            if (e.code === "disconnected")
              heldUntil = Date.now() + options.expiredPauseMs;
            else if (e.retryAfterMs !== undefined)
              heldUntil = Date.now() + e.retryAfterMs;
          throw e;
        }
        if (changed.aborted) continue;
        become("open");
        first = false;
        port.link?.("connected");
        if (came === 0)
          await pause(options.emptyPollGapMs - (Date.now() - asked), either);
      }
    },
  };
}

/** Resolves after `ms` (null: never by itself), or once `signal` aborts. */
export function pause(ms: number | null, signal: AbortSignal): Promise<void> {
  return new Promise((r) => {
    if (signal.aborted || (ms !== null && ms <= 0)) return r();
    const done = () => {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      r();
    };
    const t = ms === null ? undefined : setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** The host's listener, which cannot stop what it is told of. */
export function told<T extends unknown[]>(
  listener: ((...said: T) => void) | undefined,
): (...said: T) => void {
  return (...said) => {
    try {
      listener?.(...said);
    } catch {
      // Its own trouble.
    }
  };
}

/** `signal` too, where there is one; `late` says which of the two it was. */
export function within(ms: number, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(ms);
  return {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    late: () => timeout.aborted && !signal?.aborted,
  };
}

/** Parts being sent, or sent lately, by key: this many are remembered. */
const REMEMBERED = 500;

/**
 * A part may take several messages, and the platforms know no key to tell a
 * repeated one by. So within this process a part tried again goes on where
 * it failed, and one asked for twice at once is sent once. `units` gives the
 * id of each message, in order.
 */
export function onceEach() {
  const parts = new Map<
    string,
    { ids: string[]; running: Promise<string[]> | null }
  >();
  return (
    key: string,
    units: readonly (() => Promise<string>)[],
  ): Promise<string[]> => {
    const at = parts.get(key) ?? { ids: [], running: null };
    if (at.running) return at.running;
    parts.set(key, at);
    for (const old of parts.keys()) {
      if (parts.size <= REMEMBERED) break;
      if (!parts.get(old)?.running) parts.delete(old);
    }
    at.running = (async () => {
      try {
        for (const unit of units.slice(at.ids.length))
          at.ids.push(await unit());
        return at.ids;
      } finally {
        at.running = null;
      }
    })();
    return at.running;
  };
}
