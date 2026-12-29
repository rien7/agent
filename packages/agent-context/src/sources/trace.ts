/**
 * Where the agent was, from the engine's trace (`core/trace.ts`), for a
 * session that replaces another:
 * - `trace.plan`: the open steps of the todo list the agent last wrote, when
 *   the recycle is warm, the list is the replaced session's and is recent;
 *   standing `own`.
 * - `trace.actions`: the replaced session's last actions, failed ones
 *   prefixed with `!`; standing `record`. Longer when warm.
 * - `trace.turn`: every call of a turn that outgrew the replaced session and
 *   goes on in this one, always in full (`Block.turn`); the actions are then
 *   those before it.
 * - `trace.note.N`: the agent's last words of its last turns, when warm;
 *   standing `own`.
 *
 * Nothing on a conversation's first session or at a turn: the trace is what
 * the session itself just did.
 */

import type { Block } from "../core/blocks.ts";
import type { ContextScope, ContextSource } from "../core/source.ts";
import { fitLines } from "../core/tokens.ts";
import type { Trace } from "../core/trace.ts";
import { contextDefaults } from "../defaults.ts";

export interface TraceSourceOptions {
  /** The engine's trace for a conversation: `engine.trace` or a read of the same store. */
  read(conversation: string): Promise<Trace | null>;
  /** A todo list older than this is not shown. Default: contextDefaults.traceSource.planMaxAgeMs. */
  planMaxAgeMs?: number;
  /** Actions shown after a cold recycle. Default: contextDefaults.traceSource.actions. */
  actions?: number;
  /** Actions shown after a warm recycle. Default: contextDefaults.traceSource.warmActions. */
  warmActions?: number;
  /** Last notes shown when warm. Default: contextDefaults.traceSource.notes. */
  notes?: number;
  /** Tokens per note. Default: contextDefaults.traceSource.noteTokens. */
  noteTokens?: number;
  /** What is said before and after the calls of a turn that goes on. Default: contextDefaults.traceSource.turnBefore and turnAfter. */
  turnText?: { before: string; after: string };
  /** Default: contextDefaults.traceSource.id. */
  id?: string;
}

const MARK = { done: "✓", failed: "!", started: "?" } as const;

const time = (iso: string) => (iso.length >= 19 ? iso.slice(11, 19) : iso);

export function traceSource(options: TraceSourceOptions): ContextSource {
  const id = options.id ?? contextDefaults.traceSource.id;
  const maxAge =
    options.planMaxAgeMs ?? contextDefaults.traceSource.planMaxAgeMs;
  return {
    id,
    async blocks(scope: ContextScope): Promise<readonly Block[]> {
      const opening = scope.opening;
      if (!opening || opening.reason !== "recycle" || !opening.previous)
        return [];
      const trace = await options.read(scope.conversation);
      if (!trace) return [];
      const previous = opening.previous;
      const out: Block[] = [];

      // One with calls that are not in it does not say what was done.
      const did = trace.turn;
      const turn =
        did &&
        did.id === opening.resend &&
        did.calls.length > 0 &&
        !did.more &&
        !did.partial
          ? did
          : null;
      if (turn) {
        const say = options.turnText ?? {
          before: contextDefaults.traceSource.turnBefore,
          after: contextDefaults.traceSource.turnAfter,
        };
        const count = (state: string) =>
          turn.calls.filter((c) => c.state === state).length;
        out.push({
          id: `${id}.turn`,
          source: id,
          delivery: "opening",
          standing: "record",
          priority: 40,
          whole: true,
          turn: turn.id,
          attrs: {
            calls: String(turn.calls.length),
            ...(count("failed") ? { failed: String(count("failed")) } : {}),
            ...(count("started") ? { unsure: String(count("started")) } : {}),
          },
          text: [
            say.before,
            ...turn.calls.map(
              (c) =>
                `${MARK[c.state]} ${time(c.at)} ${c.tool}${c.detail ? ` ${c.detail}` : ""}`,
            ),
            say.after,
          ].join("\n"),
        });
      }

      const plan = trace.plan;
      if (
        opening.warm &&
        plan &&
        plan.session === previous &&
        Date.parse(scope.now) - Date.parse(plan.at) <= maxAge
      ) {
        const open = plan.steps.filter((s) => s.state !== "done");
        if (open.length > 0)
          out.push({
            id: `${id}.plan`,
            source: id,
            delivery: "opening",
            standing: "own",
            priority: 20,
            attrs: { at: plan.at, open: `${open.length}/${plan.steps.length}` },
            text: open
              .map((s) => `[${s.state === "active" ? "~" : " "}] ${s.text}`)
              .join("\n"),
          });
      }

      const limit = opening.warm
        ? (options.warmActions ?? contextDefaults.traceSource.warmActions)
        : (options.actions ?? contextDefaults.traceSource.actions);
      const actions = trace.actions
        .filter(
          (a) =>
            a.session === previous &&
            (!turn?.calls[0] || a.at < turn.calls[0].at),
        )
        .slice(-limit);
      if (actions.length > 0) {
        const failed = actions.filter((a) => a.failed).length;
        out.push({
          id: `${id}.actions`,
          source: id,
          delivery: "opening",
          standing: "record",
          priority: 10,
          attrs: {
            from: (actions[0] as { at: string }).at,
            to: (actions[actions.length - 1] as { at: string }).at,
            total: String(actions.length),
            ...(failed ? { failed: String(failed) } : {}),
          },
          summary: `${actions.length} actions${failed ? `, ${failed} failed` : ""}`,
          text: actions
            .map(
              (a) =>
                `${a.failed ? "! " : ""}${time(a.at)} ${a.tool}${a.detail ? ` ${a.detail}` : ""}`,
            )
            .join("\n"),
        });
      }

      if (opening.warm) {
        const notes = trace.notes
          .filter((n) => n.session === previous)
          .slice(-(options.notes ?? contextDefaults.traceSource.notes));
        notes.forEach((n, i) => {
          const fit = fitLines(
            n.text,
            options.noteTokens ?? contextDefaults.traceSource.noteTokens,
          );
          out.push({
            id: `${id}.note.${i}`,
            source: id,
            delivery: "opening",
            standing: "own",
            priority: i,
            attrs: {
              at: n.at,
              ...(fit.complete ? {} : { cut: String(fit.omittedLines) }),
            },
            text: fit.text,
          });
        });
      }
      return out;
    },
  };
}
