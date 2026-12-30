/**
 * `judgeScreen`: a run `screen` (`createAgent({ run: { screen } })`) that
 * asks a judge (`@rien7/agent/judge`) one yes-or-no question per stream:
 * is this worth a turn now? Yes at `threshold` or more wakes; a refused
 * answer is a no.
 *
 * - A transient judge failure holds the stream (`later`), at most
 *   `retries` times in a row; any other failure, or the last retry, skips.
 * - Streams are judged `concurrency` at a time. Cut off by the run (its
 *   `screenTimeoutMs`), what is decided stands and the rest is `later`.
 * - Over `perHour` / `perDay` calls, streams are skipped without asking.
 *   With `store` the count outlives the process (`prefixKv(store,
 *   "screen/")`); without, it starts again at each start.
 * - `onJudged` sees each outcome (a log, the journal).
 *
 * The question describes the mechanism only; what matters to this agent is
 * the host's `instructions`, read again at each screening, so what the agent
 * or its owner changed in them holds from then on.
 *
 * A host may ask more (`questions`: which of its concerns, how urgent) and
 * decide itself (`verdict`): wake and say why, skip, or hold until later (out
 * of quiet hours, say). `evidence` is what the judge is shown of a stream.
 */

import type { Member } from "@rien7/agent-inbox";
import {
  type Judge,
  type Judgment,
  type Question,
  transientJudgeError,
  yes,
} from "@rien7/agent-judge";
import type { Screen, ScreenItem, ScreenVerdict } from "@rien7/agent-run";
import { kitDefaults } from "./defaults.ts";
import { isCount, listOf } from "./shape.ts";
import { checkKv } from "./stores.ts";
import type { KeyValue } from "./types.ts";

export interface JudgeScreenOptions {
  judge: Judge;
  /** What is worth a turn for this agent; a function is read at each screening. */
  instructions: string | (() => string | Promise<string>);
  /** Asked after `wake` (named so); a function is read at each screening. Their names are not `wake`. */
  questions?:
    | readonly Question[]
    | (() => readonly Question[] | Promise<readonly Question[]>);
  /** What the judge is shown of a stream. Default: `screenEvidence`. */
  evidence?: (item: ScreenItem) => unknown;
  /**
   * The verdict of a judgment. Default: wake at `threshold`, else skip.
   * Throwing counts as a failure of the judge's that is not transient.
   */
  verdict?: (
    judgment: Judgment,
    item: ScreenItem,
  ) => ScreenVerdict | Promise<ScreenVerdict>;
  /** The probability of yes that wakes. Default: kitDefaults.judgeScreen.threshold. */
  threshold?: number;
  /** Judge calls allowed an hour. Default: kitDefaults.judgeScreen.perHour. */
  perHour?: number;
  /** Judge calls allowed a day. Default: kitDefaults.judgeScreen.perDay. */
  perDay?: number;
  /** Where the calls of the last day are counted; default memory. */
  store?: KeyValue;
  /** Holds after a transient failure before skipping, each `retryMs`. Default: kitDefaults.judgeScreen.retries. */
  retries?: number;
  /** Default: kitDefaults.judgeScreen.retryMs. */
  retryMs?: number;
  /** Judge calls at once within one screening. Default: kitDefaults.judgeScreen.concurrency. */
  concurrency?: number;
  /** The question; default asks whether the agent should look now. */
  question?: string;
  onJudged?(
    stream: string,
    outcome:
      | { judgment: Judgment; verdict: ScreenVerdict }
      | { error: unknown; verdict: ScreenVerdict }
      | { limit: true; verdict: "skip" },
  ): void;
  now?: () => number;
}

const QUESTION =
  "Should the agent look at these entries now? Only when they concern it, need something done, or the people there would want it to act now; when unsure, no.";

const HOUR = 3_600_000;

/** The evidence for one stream: who said what, newest last. */
export function screenEvidence(item: ScreenItem) {
  const who = (m: Member) => m.name ?? m.id;
  return {
    stream: { kind: item.item.kind, title: item.item.title ?? null },
    entries: item.entries.map((e) => ({
      seq: e.seq,
      at: e.at,
      author: who(e.author),
      authorKind: e.author.kind,
      kind: e.kind,
      text: e.text,
      ...(e.attachments?.length
        ? { files: e.attachments.map((a) => a.name) }
        : {}),
    })),
  };
}

export function judgeScreen(o: JudgeScreenOptions): Screen {
  const threshold = o.threshold ?? kitDefaults.judgeScreen.threshold;
  const perHour = o.perHour ?? kitDefaults.judgeScreen.perHour;
  const perDay = o.perDay ?? kitDefaults.judgeScreen.perDay;
  const retries = o.retries ?? kitDefaults.judgeScreen.retries;
  const retryMs = o.retryMs ?? kitDefaults.judgeScreen.retryMs;
  const now = o.now ?? Date.now;
  if (o.store) checkKv(o.store);
  /** The calls of the last day, as last seen: what counts when there is no store, or it fails. */
  let calls: number[] = [];
  /** Count a call at `t` when the budget has room for it; with a store, everyone's who counts there. */
  const take = async (t: number): Promise<boolean> => {
    let room = false;
    const count = (kept: number[]) => {
      const day = kept.filter((c) => c > t - 24 * HOUR);
      const hour = day.filter((c) => c > t - HOUR).length;
      room = hour < perHour && day.length < perDay;
      return room ? [...day, t] : day;
    };
    if (o.store)
      try {
        calls = listOf(
          await o.store.update("calls", (v) => count(listOf(v, isCount))),
          isCount,
        );
        return room;
      } catch {
        // Not counted there: by what is known here.
      }
    calls = count(calls);
    return room;
  };
  const failures = new Map<string, number>();
  const tell = (
    stream: string,
    x: Parameters<NonNullable<JudgeScreenOptions["onJudged"]>>[1],
  ) => {
    try {
      o.onJudged?.(stream, x);
    } catch {
      // An observer that throws is ignored.
    }
  };
  const concurrency = Math.max(
    1,
    o.concurrency ?? kitDefaults.judgeScreen.concurrency,
  );
  return async (items, signal) => {
    // Not reached before the run cut the screening off: screened again later.
    const out: ScreenVerdict[] = items.map(() => ({ laterMs: retryMs }));
    let asked: { instructions: string; questions: readonly Question[] };
    try {
      asked = {
        instructions:
          typeof o.instructions === "function"
            ? await o.instructions()
            : o.instructions,
        questions:
          typeof o.questions === "function"
            ? await o.questions()
            : (o.questions ?? []),
      };
      if (asked.questions.some((q) => q.name === "wake"))
        throw new Error("a question of the host's is called wake");
    } catch (error) {
      // Nothing to ask by: the streams wait, as after a failure of the judge's.
      return items.map((item) => {
        const stream = item.item.stream;
        const n = (failures.get(stream) ?? 0) + 1;
        const hold = n <= retries;
        if (hold) failures.set(stream, n);
        else failures.delete(stream);
        const verdict: ScreenVerdict = hold ? { laterMs: retryMs } : "skip";
        tell(stream, { error, verdict });
        return verdict;
      });
    }
    const one = async (i: number) => {
      const item = items[i] as ScreenItem;
      const stream = item.item.stream;
      if (!(await take(now()))) {
        tell(stream, { limit: true, verdict: "skip" });
        out[i] = "skip";
        return;
      }
      try {
        const judgment = await o.judge.judge(
          {
            instructions: asked.instructions,
            evidence: (o.evidence ?? screenEvidence)(item),
            questions: [
              {
                kind: "predicate",
                name: "wake",
                instructions: o.question ?? QUESTION,
              },
              ...asked.questions,
            ],
          },
          signal,
        );
        failures.delete(stream);
        const p = yes(judgment, "wake");
        const verdict: ScreenVerdict = o.verdict
          ? await o.verdict(judgment, item)
          : p !== null && p >= threshold
            ? "wake"
            : "skip";
        tell(stream, { judgment, verdict });
        out[i] = verdict;
      } catch (error) {
        // Cut off by the run (a timeout) counts as a transient failure.
        const n = (failures.get(stream) ?? 0) + 1;
        const hold =
          (signal.aborted || transientJudgeError(error)) && n <= retries;
        if (hold) failures.set(stream, n);
        else failures.delete(stream);
        const verdict: ScreenVerdict = hold ? { laterMs: retryMs } : "skip";
        tell(stream, { error, verdict });
        out[i] = verdict;
      }
    };
    // At most `concurrency` calls at once; on abort, what is decided is returned (the rest stays `later`).
    let next = 0;
    const lanes = Array.from(
      { length: Math.min(concurrency, items.length) },
      async () => {
        while (!signal.aborted && next < items.length) await one(next++);
      },
    );
    const done = Promise.all(lanes);
    await Promise.race([
      done,
      new Promise<void>((r) => {
        if (signal.aborted) r();
        signal.addEventListener("abort", () => r(), { once: true });
      }),
    ]);
    return [...out];
  };
}
