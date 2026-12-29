/**
 * The run's driver over pi: follows the conversation's current session as
 * the context engine opens and recycles it, reports its events, steers and
 * aborts. On binding to a session it first gets that session's events
 * since its last send, so a turn that ended before the bind is not missed.
 */

import type { Driver, DriverEvent } from "@rien7/agent-run";
import { type PiSession, userMessage } from "./host.ts";

export interface PiDriverOptions {
  engine: {
    session(conversation: string): Promise<string | null>;
    recycle(
      conversation: string,
      reason: "switch" | "restart",
    ): Promise<unknown>;
  };
  live: (session: string) => PiSession | undefined;
  conversation: string;
  now?: () => number;
}

export function piDriver(o: PiDriverOptions): Driver {
  const listeners = new Set<(e: DriverEvent) => void>();
  const now = o.now ?? Date.now;
  let current: { session: PiSession; off: () => void } | null = null;
  const detach = () => {
    current?.off();
    current = null;
  };
  return {
    async bind() {
      const id = await o.engine.session(o.conversation);
      const session = id ? o.live(id) : undefined;
      // A refresh resumes the session under its id: that is another one to follow.
      if (
        id === current?.session.id &&
        (!session || session === current?.session)
      )
        return;
      detach();
      if (!session) return;
      const off = session.events((e) => {
        for (const l of listeners) l(e);
      });
      current = { session, off };
    },
    events(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async steer(text, images) {
      const agent = current?.session.agent;
      if (!agent?.state.isStreaming) return false;
      agent.steer(await userMessage(text, images, now()));
      return true;
    },
    async abort() {
      const agent = current?.session.agent;
      if (!agent) return;
      agent.abort();
      await agent.waitForIdle();
    },
    async close() {
      detach();
      await o.engine.recycle(o.conversation, "restart");
    },
  };
}
