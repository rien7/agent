/**
 * Sources: where context comes from. A source turns what it owns (notes, a
 * conversation, the host's objects, the runtime's own trace) into blocks;
 * the engine asks every source at each moment and packs what they give.
 *
 * Capabilities are members that may be absent, as in oar:
 * - `watch`: the source says when its content changed, so a host can act
 *   between turns; without it, changes are seen at the next turn.
 *
 * Fetching a block's `ref` is a resolver's job (`card.ts`), registered by
 * ref kind: a block whose ref has a resolver can be lowered without loss.
 *
 * A source reads; it never writes. What the agent does is written by the
 * agent's own tools or recorded from the runtime as it happens, so a
 * recycle or a crash never depends on anyone writing a handoff.
 *
 * A source that fails is reported, never taken as empty: an unknown is not
 * "nothing to do". Every source must pass `contextSourceTestkit`.
 *
 * Pure: no IO (sources do theirs behind this contract).
 */

import type { Block } from "./blocks.ts";

/** Why a new session is opening. */
export type OpeningReason =
  /** The conversation's first session (or the first this engine has seen). */
  | "new"
  /** It replaces an earlier session of the conversation. */
  | "recycle";

export interface ContextScope {
  conversation: string;
  /** ISO time of the moment. */
  now: string;
  /** The context window in tokens, as far as it is known now: for limits relative to it. */
  window?: number;
  /**
   * The session the blocks go to, by the id it was opened with (a resume may
   * give it another; this stays). What a source remembers of a session holds
   * while this is the same. Absent in a new session's opening: it has no id
   * yet, and it may not come about, in which case the one before goes on.
   */
  session?: string;
  /**
   * Present when a new session's opening is being built: sources may then
   * return `opening` blocks. Absent at every turn and on a refresh.
   */
  opening?: {
    reason: OpeningReason;
    /** The agent was at work recently (see `Decision.warm`): its own notes are still current. */
    warm: boolean;
    /** The session being replaced, when there is one. */
    previous?: string;
    /** The message the new session opens to answer, so it is not shown twice. */
    trigger?: string;
    /**
     * The message whose turn outgrew the session being replaced: it is sent
     * again in this one, and has to see what it did already (`Block.turn`).
     */
    resend?: string;
  };
}

export interface ContextSource {
  /** Stable and unique among the engine's sources. */
  readonly id: string;
  /** The blocks for this scope. Throws when it cannot tell; never returns [] for "unknown". */
  blocks(scope: ContextScope): Promise<readonly Block[]>;
  /** Calls `changed` when content for this conversation may have changed; returns the unsubscribe. */
  watch?(conversation: string, changed: () => void): () => void;
}

export interface Gathered {
  blocks: Block[];
  /** Which source gave each block id. */
  from: Map<string, string>;
  failed: { source: string; error: string }[];
  /** What each failed source threw. */
  errors: Map<string, unknown>;
}

/** Ask every source, in order; failures are collected, not thrown. */
export async function gather(
  sources: readonly ContextSource[],
  scope: ContextScope,
): Promise<Gathered> {
  const results = await Promise.allSettled(sources.map((s) => s.blocks(scope)));
  const out: Gathered = {
    blocks: [],
    from: new Map(),
    failed: [],
    errors: new Map(),
  };
  results.forEach((r, i) => {
    const source = sources[i] as ContextSource;
    if (r.status === "rejected") {
      out.failed.push({ source: source.id, error: errorText(r.reason) });
      out.errors.set(source.id, r.reason);
      return;
    }
    for (const b of r.value) {
      out.blocks.push(b);
      if (!out.from.has(b.id)) out.from.set(b.id, source.id);
    }
  });
  return out;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
