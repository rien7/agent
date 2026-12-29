/**
 * Running bridges: their inbound side, for anything that has an inbox (an
 * agent, a relay, a host with only a record). Each bridge with `connect` is
 * connected, and connected again when that ends, until closed. Sending is
 * `inbox.sync`, whenever the host wants it.
 *
 * It decides nothing about what comes in: who wrote it and where a new chat
 * goes are hooks (`identify`, `route`), asked before the inbox's own.
 */

import type { Bridge, BridgeKv, BridgePort, BridgeTarget } from "./bridges.ts";
import { inboxDefaults } from "./defaults.ts";
import type { Inbox, PortHooks } from "./inbox.ts";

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
}

export interface RunningBridges {
  /** Disconnect them all; resolves once they stopped, or after `closeMs`. */
  close(): Promise<void>;
}

export function runBridges(options: RunBridgesOptions): RunningBridges {
  const { inbox, bridges, identify, route } = options;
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

  function run(bridge: Bridge): Promise<void> {
    const inner = inbox.port(bridge.id, {
      kv: options.kv(bridge.id),
      ...(options.secrets ? { secrets: options.secrets(bridge.id) } : {}),
      ...(identify ? { identify } : {}),
      ...(route ? { route } : {}),
    });
    /** Chats whose other side was last said to be working, or gone. */
    const live = new Map<string, BridgeTarget>();
    const port: BridgePort = {
      ...inner,
      status(target, state) {
        const key = JSON.stringify([target.chat, target.thread ?? null]);
        if (state === "idle") live.delete(key);
        else live.set(key, target);
        inner.status(target, state);
      },
    };
    return keep(bridge, port, () => {
      // What it said of the other side no longer holds.
      for (const target of [...live.values()]) port.status(target, "idle");
    });
  }

  async function keep(bridge: Bridge, port: BridgePort, ended: () => void) {
    for (let n = 0; !signal.aborted; ) {
      const began = Date.now();
      try {
        await bridge.connect?.(port, signal);
      } catch (e) {
        if (!signal.aborted) failed(bridge.id, e);
      }
      ended();
      if (signal.aborted) return;
      const wait = (i: number) => waits[Math.min(i, waits.length - 1)] ?? 0;
      // One that held for longer than its wait starts over.
      if (Date.now() - began > wait(n)) n = 0;
      await pause(wait(n++), signal);
    }
  }

  const running = bridges.filter((b) => b.connect).map(run);
  return {
    async close() {
      ctrl.abort();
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
