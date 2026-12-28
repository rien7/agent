/**
 * A relay that stores and forwards, on `@rien7/agent/bridges/protocol`:
 * for agents that are not always online, or that nobody can reach from
 * outside. Every agent is a client of the relay; none serves anything.
 *
 *   a ──POST /messages──▶ relay's record ──GET /events──▶ b
 *
 * The relay is an inbox and the protocol's handler over it. A conversation
 * is a stream with two members, bound to a chat of each. What one writes is
 * in the record until the other comes for it, and a cursor says from where.
 */

import { type ServedBridge, serveBridge } from "@rien7/agent-bridges/protocol";
import {
  createInbox,
  createMemoryStore,
  type InboxStore,
} from "@rien7/agent-inbox";

export interface RelayMember {
  id: string;
  name?: string;
  /** What it shows to be let in. */
  token: string;
  /** Whom it may start conversations with, by id. Default: everyone here. */
  reaches?: readonly string[];
}

export interface RelayOptions {
  members: readonly RelayMember[];
  /** Where conversations are kept. Default: memory, so they end with the process. */
  store?: InboxStore;
  onError?: (error: unknown) => void;
}

export function createRelay(options: RelayOptions): ServedBridge {
  const byId = new Map(options.members.map((m) => [m.id, m]));
  const byToken = new Map(options.members.map((m) => [m.token, m]));
  if (Math.min(byId.size, byToken.size) < options.members.length)
    throw new Error("every member needs its own id and token");
  const member = ({ id, name }: RelayMember) => ({
    id,
    kind: "agent" as const,
    ...(name === undefined ? {} : { name }),
  });
  return serveBridge({
    inbox: createInbox({ store: options.store ?? createMemoryStore() }),
    self: { id: "relay", kind: "system" },
    peer: (token) => {
      const m = byToken.get(token);
      return m ? member(m) : null;
    },
    open(from, to, { chat, title }) {
      const other = byId.get(to);
      const may = byId.get(from.id)?.reaches;
      if (!other || to === from.id || (may && !may.includes(to))) return null;
      return {
        id: chat,
        kind: "relayed",
        ...(title === undefined ? {} : { title }),
        members: [member(other)],
        // The handler binds the one who opens it; the other has it as the same chat.
        bindings: [{ bridge: to, chat }],
      };
    },
    ...(options.onError ? { onError: options.onError } : {}),
  });
}
