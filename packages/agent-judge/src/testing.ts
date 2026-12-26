/**
 * A scripted judge for tests: `answer(input)` gives each question's answer
 * (absent: refused), or throws to fail the call. Calls are kept.
 */

import type { Answer, Judge, JudgeInput, Judgment } from "./judge.ts";

export interface ScriptedJudge extends Judge {
  calls: JudgeInput[];
}

export function scriptedJudge(
  answer: (
    input: JudgeInput,
  ) =>
    | Record<string, Answer | null | undefined>
    | Promise<Record<string, Answer | null | undefined>>,
  o: { model?: string; ms?: number } = {},
): ScriptedJudge {
  const j: ScriptedJudge = {
    model: o.model ?? "scripted",
    calls: [],
    async judge(input, signal) {
      j.calls.push(input);
      if (signal?.aborted) throw new Error("aborted");
      const given = await answer(input);
      const answers: Judgment["answers"] = {};
      const refused: string[] = [];
      for (const q of input.questions) {
        const a = given[q.name] ?? null;
        answers[q.name] = a;
        if (!a) refused.push(q.name);
      }
      return {
        answers,
        refused,
        model: j.model,
        usage: { input: 10, output: 1 },
        ms: o.ms ?? 1,
      };
    },
  };
  return j;
}

/** A predicate answer. */
export const p = (probability: number): Answer => ({
  kind: "predicate",
  probability,
});
