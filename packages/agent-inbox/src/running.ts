/**
 * Running bridges: their inbound side, for anything that has an inbox (an
 * agent, a relay, a host with only a record). Each bridge with `connect` is
 * connected, and connected again when that ends, until closed. Sending is
 * `inbox.sync`, whenever the host wants it.
 *
 * How each stands with its platform is known (`links`), so "cannot be
 * reached" is told from "nothing came".
 *
 * It decides nothing about what comes in: who wrote it and where a new chat
 * goes are hooks (`identify`, `route`), asked before the inbox's own.
 */

import { maskTokens } from "@rien7/agent-tools";
import type {
  Bridge,
  BridgeKv,
  BridgePort,
  BridgeTarget,
  LinkState,
} from "./bridges.ts";
import { inboxDefaults } from "./defaults.ts";
import type { Inbox, PortHooks } from "./inbox.ts";

/** How one bridge stands with its platform now. Times are epoch milliseconds. */
export interface BridgeLink {
  bridge: string;
  state: LinkState;
  /** Since when it is in this state. */
  since: number;
  /** Not `connected`, after it failed: since when it has been failing, however often it was tried. */
  downSince?: number;
  /** How often it failed since then. */
  failures?: number;
  /** What it last failed with, token-masked. Absent: it ended without saying. */
  error?: string;
  /** `down`: when it is tried again. */
  retryAt?: number;
}

export interface RunBridgesOptions extends PortHooks {
  inbox: Inbox;
  /** Those without `connect` have no inbound side, and are left alone. */
  bridges: readonly Bridge[];
  /** Where each bridge keeps its own place in its outside platform. */
  kv: (bridge: string) => BridgeKv;
  /** Where each bridge keeps what is secret (`BridgePort.secrets`). Absent: it keeps none over a restart. */
  secrets?: (bridge: string) => BridgeKv;
  /** Waits (ms) before one whose `connect` ended is connected again. Default: inboxDefaults.bridges.reconnectMs. */
  reconnectMs?: readonly number[];
  /** How long `close` waits for bridges to stop (ms). Default: inboxDefaults.bridges.closeMs. */
  closeMs?: number;
  /** A bridge's `connect` failed (it is connected again later). */
  onError?: (bridge: string, error: unknown) => void;
  /** Each change of a bridge's link from its first `connecting` on; `links` has it already. */
  onLink?: (link: BridgeLink) => void;
}

export interface RunningBridges {
  /** How each bridge with `connect` stands. Closed: none. */
  links(): BridgeLink[];
  /** Try one that is `down` again now, instead of at its `retryAt`. False: nothing was waiting. */
  retry(bridge: string): boolean;
  /** Disconnect them all; resolves once they stopped, or after `closeMs`. */
  close(): Promise<void>;
}

export function runBridges(options: RunBridgesOptions): RunningBridges {
  const { inbox, bridges, identify, route, self } = options;
  if (new Set(bridges.map((b) => b.id)).size < bridges.length)
    throw new Error("two bridges have one id");
  const waits = options.reconnectMs ?? inboxDefaults.bridges.reconnectMs;
  const ctrl = new AbortController();
  const { signal } = ctrl;

  const failed = (bridge: string, e: unknown) => {
    try {
      options.onError?.(bridge, e);
    } catch {
      // Whoever is told does not stop the bridge.
    }
  };

  /** Ends the wait of a bridge before it is connected again. */
  const waiting = new Map<string, () => void>();
  const links = new Map<string, BridgeLink>();
  /** `fresh`: only what is said now counts, not what it failed with before. */
  const link = (
    bridge: string,
    next: Pick<BridgeLink, "state"> & Partial<BridgeLink>,
    fresh: boolean,
  ) => {
    if (signal.aborted) return;
    const was = links.get(bridge);
    const { downSince, failures, error } = (!fresh && was) || {};
    const now = Date.now();
    const made: BridgeLink = {
      bridge,
      since: was?.state === next.state ? was.since : now,
      ...(downSince === undefined ? {} : { downSince }),
      ...(failures === undefined ? {} : { failures }),
      ...(error === undefined ? {} : { error }),
      ...next,
    };
    links.set(bridge, made);
    const keys = new Set([...Object.keys(was ?? {}), ...Object.keys(made)]);
    if ([...keys].every((k) => was?.[k as "state"] === made[k as "state"]))
      return;
    try {
      options.onLink?.({ ...made });
    } catch {
      // Whoever is told does not stop the bridge.
    }
  };
  /** Something came in: whatever was said of it, it is connected. */
  const heard = (bridge: string) => {
    if (links.get(bridge)?.state !== "connected")
      link(bridge, { state: "connected" }, true);
  };

  function run(bridge: Bridge): Promise<void> {
    const inner = inbox.port(bridge.id, {
      kv: options.kv(bridge.id),
      ...(options.secrets ? { secrets: options.secrets(bridge.id) } : {}),
      ...(identify ? { identify } : {}),
      ...(route ? { route } : {}),
      ...(self === undefined ? {} : { self }),
    });
    /** Chats whose other side was last said to be working, or gone. */
    const live = new Map<string, BridgeTarget>();
    const port: BridgePort = {
      ...inner,
      link: (state, retryAt) =>
        link(
          bridge.id,
          { state, ...(retryAt === undefined ? {} : { retryAt }) },
          state !== "down",
        ),
      ingest(input) {
        heard(bridge.id);
        return inner.ingest(input);
      },
      read(target, externalId, by) {
        heard(bridge.id);
        return inner.read(target, externalId, by);
      },
      status(target, state) {
        heard(bridge.id);
        const key = JSON.stringify([target.chat, target.thread ?? null]);
        if (state === "idle") live.delete(key);
        else live.set(key, target);
        inner.status(target, state);
      },
    };
    return keep(bridge, port, () => {
      // What it said of the other side no longer holds.
      for (const target of [...live.values()]) inner.status(target, "idle");
      live.clear();
    });
  }

  async function keep(bridge: Bridge, port: BridgePort, ended: () => void) {
    links.set(bridge.id, {
      bridge: bridge.id,
      state: "connecting",
      since: Date.now(),
    });
    // Whoever asked for this has `links` before the first change is told.
    await null;
    for (let n = 0; !signal.aborted; ) {
      const began = Date.now();
      link(bridge.id, { state: "connecting" }, false);
      let error: string | undefined;
      try {
        await bridge.connect?.(port, signal);
      } catch (e) {
        error = maskTokens(e instanceof Error ? e.message : String(e));
        if (!signal.aborted) failed(bridge.id, e);
      }
      ended();
      if (signal.aborted) return;
      const wait = (i: number) => waits[Math.min(i, waits.length - 1)] ?? 0;
      // One that held for longer than its wait starts over.
      if (Date.now() - began > wait(n)) n = 0;
      const ms = wait(n++);
      const was = links.get(bridge.id);
      link(
        bridge.id,
        {
          state: "down",
          downSince: was?.downSince ?? Date.now(),
          failures: (was?.failures ?? 0) + 1,
          ...(error === undefined ? {} : { error }),
          retryAt: Date.now() + ms,
        },
        true,
      );
      const sooner = new AbortController();
      waiting.set(bridge.id, () => sooner.abort());
      await pause(ms, AbortSignal.any([signal, sooner.signal]));
      waiting.delete(bridge.id);
    }
  }

  const running = bridges.filter((b) => b.connect).map(run);
  return {
    links: () => [...links.values()].map((l) => ({ ...l })),
    retry(bridge) {
      const go = waiting.get(bridge);
      go?.();
      return go !== undefined;
    },
    async close() {
      ctrl.abort();
      links.clear();
      const late = new AbortController();
      await Promise.race([
        Promise.all(running),
        pause(options.closeMs ?? inboxDefaults.bridges.closeMs, late.signal),
      ]);
      late.abort();
    },
  };
}

/** Resolves after `ms`, or once `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((r) => {
    if (signal.aborted) return r();
    const done = () => {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      r();
    };
    const t = setTimeout(done, ms);
    (t as { unref?: () => void }).unref?.();
    signal.addEventListener("abort", done, { once: true });
  });
}
