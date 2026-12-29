/**
 * What a run keeps across restarts: the turn in flight, what comes next (a
 * resend, a follow-up, a recovery), its wake memory, and the runtime's
 * background work (running, or ended and owed a turn).
 * Everything else (what was read, what was said) is in the inbox already.
 */

import type { ReadSpan } from "@rien7/agent-inbox";
import type { WakeState } from "./wake.ts";

/** `agent`: only other agents' messages drove it. `runtime`: for the agent's own background work (begun by the runtime, or owed to it). */
export type TurnReason =
  | "person"
  | "agent"
  | "auto"
  | "follow_up"
  | "retry"
  | "recover"
  | "runtime";

export interface Turn {
  id: string;
  focus: string[];
  reason: TurnReason;
  /** 1 for the first send; resends of the same turn count up. */
  attempt: number;
  startedAt: number;
  /** `starting`: sent, not yet confirmed (nothing committed); `active`: running, its context committed. */
  state: "starting" | "active" | "stopping";
  /** A follow-up's own text. */
  note?: string;
  /** The turn this one follows up. */
  parent?: string;
  /** How many times it was moved to a new session because the context was too large for it (`resendOverflow`). */
  renewed?: number;
  /** Of `read`, what was steered in: not in the turn's text, so a new session does not have it. */
  steered?: ReadSpan[];
  /** Begun by the runtime itself, not sent: there is nothing to resend. */
  native?: true;
  /**
   * The entries the turn was given, per stream: a chat's messages in its
   * text and steered in, the focused streams' unread entries. A resend keeps
   * them; a follow-up carries its parent's.
   */
  read?: ReadSpan[];
}

/** Background work of the runtime's that ended or was lost. */
export interface TaskEnd {
  taskId: string;
  status: "completed" | "failed" | "stopped" | "lost";
  summary?: string;
}

/** A turn that comes by itself: a resend, a policy's follow-up, a recovery. */
export interface NextTurn {
  /** As it is sent: a resend has its turn's id and the next `attempt`, a follow-up its `note` and `parent`. */
  turn: Turn;
  /** When it is due (epoch milliseconds). */
  at: number;
}

export interface RunRecord {
  turn: Turn | null;
  /**
   * What comes next, from the save that ends the turn before it until it is
   * handed to the runtime. While it is being prepared, `turn` is the same
   * turn, `starting`: with `next` it was not sent, without it it may have been.
   */
  next?: NextTurn;
  wake: WakeState;
  /** The runtime's background work still running (lost if the run restarts). */
  tasks?: Record<string, { startedAt: number; type?: string; title?: string }>;
  /** Work that ended since the last turn began: a turn is owed for it. */
  owed?: { since: number; ended: TaskEnd[] };
}

export interface RunStore {
  get(): Promise<RunRecord | null>;
  put(record: RunRecord): Promise<void>;
}

export function memoryRunStore(): RunStore & { record: RunRecord | null } {
  const s = {
    record: null as RunRecord | null,
    get: async () => (s.record ? structuredClone(s.record) : null),
    put: async (r: RunRecord) => {
      s.record = structuredClone(r);
    },
  };
  return s;
}

/** Over any key-value store with JSON values (a `ContextStore`, say). */
export function kvRunStore(
  kv: {
    get(key: string): Promise<unknown>;
    put(key: string, value: unknown): Promise<void>;
  },
  key: string,
): RunStore {
  return {
    get: async () => ((await kv.get(key)) as RunRecord | undefined) ?? null,
    put: (r) => kv.put(key, r),
  };
}
