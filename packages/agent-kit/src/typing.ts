/**
 * "Typing" in outside chats: while a turn about a stream runs, the bridges
 * the stream is bound to are asked to show that a reply is being written
 * (`Bridge.typing`), again before each showing goes away.
 *
 * A courtesy: nothing waits for it, and a call that fails changes nothing.
 * It is not shown where the agent may not write (`writesTo`), nor while the
 * turn waits for a person's answer: nothing is being written then.
 */

import type { Binding, Inbox, Stream } from "@rien7/agent-inbox";
import {
  type Bridge,
  BridgeError,
  type BridgeTarget,
} from "@rien7/agent-inbox/bridges";
import type { Run, Turn } from "@rien7/agent-run";
import { kitDefaults } from "./defaults.ts";

/** Shows typing for `run`'s turns until the returned function is called. */
export function showTyping(o: {
  run: Run;
  inbox: Inbox;
  bridges: readonly Bridge[];
  mayWrite(stream: Stream, to: readonly Binding[]): Promise<boolean>;
}): () => void {
  const bridges = new Map(
    o.bridges.filter((b) => b.typing).map((b) => [b.id, b]),
  );
  if (bridges.size === 0) return () => undefined;
  /** The turn it is shown for; aborted once that is over. */
  let shown: AbortController | null = null;
  const over = () => {
    shown?.abort();
    shown = null;
  };

  async function begin(turn: Turn, signal: AbortSignal) {
    const seen = new Set<string>();
    for (const id of turn.focus) {
      const stream = await o.inbox.stream(id);
      if (!stream || !stream.bindings.some((b) => bridges.has(b.bridge)))
        continue;
      if (!(await o.mayWrite(stream, stream.bindings))) continue;
      if (signal.aborted) return;
      for (const b of stream.bindings) {
        const bridge = bridges.get(b.bridge);
        const key = JSON.stringify([b.bridge, b.chat, b.thread ?? null]);
        if (!bridge || seen.has(key)) continue;
        seen.add(key);
        void keep(
          bridge,
          {
            chat: b.chat,
            ...(b.thread === undefined ? {} : { thread: b.thread }),
          },
          signal,
        );
      }
    }
  }

  async function keep(
    bridge: Bridge,
    target: BridgeTarget,
    signal: AbortSignal,
  ) {
    const d = kitDefaults.typing;
    const every = (bridge.typingMs ?? d.showsMs) * d.again;
    // One asked between turns is not about this turn.
    const asking = () => {
      const { turn, approvals } = o.run.activity();
      return approvals.some((a) => a.turn === turn?.id);
    };
    while (!signal.aborted) {
      const began = Date.now();
      let wait = every;
      if (!asking())
        try {
          await bridge.typing?.(target);
        } catch (e) {
          if (e instanceof BridgeError) {
            if (!e.retryable) return;
            wait = Math.max(wait, e.retryAfterMs ?? 0);
          }
        }
      await pause(wait - (Date.now() - began), signal);
    }
  }

  const off = o.run.on((e) => {
    if (e.kind === "turn_started") {
      over();
      // Stopped before the runtime took it.
      if (e.turn.state !== "active") return;
      const ctrl = new AbortController();
      shown = ctrl;
      begin(e.turn, ctrl.signal).catch(() => undefined);
    } else if (e.kind === "turn_stopping" || e.kind === "turn_ending") over();
  });
  return () => {
    off();
    over();
  };
}

/** Resolves after `ms`, or once `signal` aborts; it does not keep the process. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((r) => {
    if (signal.aborted) return r();
    const done = () => {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      r();
    };
    const t = setTimeout(done, Math.max(1, ms));
    (t as { unref?: () => void }).unref?.();
    signal.addEventListener("abort", done, { once: true });
  });
}
