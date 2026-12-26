/**
 * Judges over HTTP decision APIs. Both speak `Judge`; only the wire differs:
 *
 * - `openaiDecisions`: OpenAI Decisions (`POST /v1/decisions`): questions
 *   as an array, answers in order (or by name).
 * - `systemOne`: System One (TypeSafe `POST /v1/systemone`; OpenRouter's
 *   Decisions `POST /api/alpha/decisions` takes the same shape): the rules
 *   and evidence as `state`, questions and answers by name.
 *
 * Retries 429, 5xx, network errors and timeouts within a deadline
 * (`Retry-After` wins, up to 10 s). The key is never logged.
 */

import { judgeDefaults } from "./defaults.ts";
import {
  type Answer,
  checkChoice,
  checkScore,
  type Judge,
  JudgeError,
  type JudgeInput,
  type Judgment,
  judgePreamble,
  obj,
  probabilityOf,
  type Question,
  usageOf,
} from "./judge.ts";

export interface HttpJudgeOptions {
  apiKey: string;
  /** Default: judgeDefaults.openaiDecisions.model / judgeDefaults.systemOne.model. */
  model?: string;
  /** Default: judgeDefaults.openaiDecisions.url / judgeDefaults.systemOne.url. */
  url?: string;
  fetch?: typeof fetch;
  /** Before the caller's instructions. Default: judgeDefaults.http.preamble (`judgePreamble`). */
  preamble?: string;
  /** Per attempt. Default: judgeDefaults.http.timeoutMs. */
  timeoutMs?: number;
  /** Retries. Default: judgeDefaults.http.retries. */
  retries?: number;
  /** Before each retry. Default: judgeDefaults.http.backoffMs. */
  backoffMs?: readonly number[];
  /** All attempts together. Default: judgeDefaults.http.deadlineMs. */
  deadlineMs?: number;
}

// ---- OpenAI Decisions ----

export function decisionsRequest(
  model: string,
  input: JudgeInput,
  preamble = judgePreamble,
) {
  return {
    model,
    input: [
      {
        role: "user",
        content: [
          { type: "input_text", text: `${preamble}\n\n${input.instructions}` },
          { type: "input_json", data: input.evidence },
        ],
      },
    ],
    questions: input.questions.map((q) =>
      q.kind === "predicate"
        ? { type: "predicate", name: q.name, instructions: q.instructions }
        : q.kind === "choice"
          ? {
              type: "choice",
              name: q.name,
              instructions: q.instructions,
              choices: q.choices.map((c) => ({ ...c })),
            }
          : {
              type: "score",
              name: q.name,
              instructions: q.instructions,
              levels: q.levels.map((l) => ({
                label: l.value,
                description: l.description,
              })),
            },
    ),
  };
}

export function parseDecisions(
  body: unknown,
  input: JudgeInput,
  model: string,
  ms: number,
): Judgment {
  const b = obj(body);
  if (!b || !Array.isArray(b.answers)) throw new JudgeError("invalid");
  const names = input.questions.map((q) => q.name);
  const byName = new Map<string, Record<string, unknown> | null>();
  b.answers.forEach((raw: unknown, i: number) => {
    const a = obj(raw);
    if (!a) return;
    // Position only for an unnamed answer, never for an unknown name.
    const name = a.name == null ? names[i] : a.name;
    if (typeof name !== "string" || !names.includes(name)) return;
    byName.set(name, byName.has(name) ? null : a);
  });
  const answer = (q: Question): Answer | null => {
    const a = byName.get(q.name);
    if (!a || a.type !== q.kind) return null;
    const entries = Array.isArray(a.probabilities)
      ? a.probabilities.map(obj)
      : [];
    if (entries.some((e) => e === null)) return null;
    const es = entries as Record<string, unknown>[];
    if (q.kind === "predicate") {
      const p = probabilityOf(a.probability);
      return p === null ? null : { kind: "predicate", probability: p };
    }
    if (q.kind === "choice")
      return checkChoice(
        q,
        a.choice,
        a.confidence,
        es.map((e) => ({ value: e.value, probability: e.probability })),
      );
    // Each level's label must be the one asked at its index.
    if (!es.every((e) => q.levels[Number(e.value)]?.value === e.label))
      return null;
    return checkScore(
      q,
      a.score,
      a.confidence,
      es.map((e) => ({ index: e.value, probability: e.probability })),
    );
  };
  return judgment(b, input, answer, model, ms);
}

// ---- System One ----

export function systemOneRequest(
  model: string,
  input: JudgeInput,
  preamble = judgePreamble,
) {
  return {
    model,
    state: {
      instructions: `${preamble}\n\n${input.instructions}`,
      evidence: input.evidence,
    },
    questions: Object.fromEntries(
      input.questions.map((q) => [
        q.name,
        q.kind === "predicate"
          ? { type: "noul", instructions: q.instructions }
          : q.kind === "choice"
            ? {
                type: "choice",
                instructions: q.instructions,
                criteria: Object.fromEntries(
                  q.choices.map((c) => [c.value, c.description]),
                ),
              }
            : {
                type: "score",
                instructions: q.instructions,
                criteria: q.levels.map((l) => l.description),
              },
      ]),
    ),
  };
}

export function parseSystemOne(
  body: unknown,
  input: JudgeInput,
  model: string,
  ms: number,
): Judgment {
  const b = obj(body);
  const answers = obj(b?.answers);
  if (!b || !answers) throw new JudgeError("invalid");
  const entries = (v: unknown) =>
    Object.entries(obj(v) ?? {}).map(([value, probability]) => ({
      value,
      probability,
    }));
  const answer = (q: Question): Answer | null => {
    const a = obj(answers[q.name]);
    if (!a) return null;
    if (q.kind === "predicate") {
      if (a.type !== "noul") return null;
      const p = probabilityOf(a.noul);
      return p === null ? null : { kind: "predicate", probability: p };
    }
    if (a.type !== q.kind) return null;
    if (q.kind === "choice")
      return checkChoice(q, a.choice, a.confidence, entries(a.probabilities));
    return checkScore(
      q,
      a.score,
      a.confidence,
      entries(a.probabilities).map((e) => ({
        index: /^\d+$/.test(e.value) ? Number(e.value) : null,
        probability: e.probability,
      })),
    );
  };
  return judgment(b, input, answer, model, ms);
}

function judgment(
  b: Record<string, unknown>,
  input: JudgeInput,
  answer: (q: Question) => Answer | null,
  model: string,
  ms: number,
): Judgment {
  const answers: Record<string, Answer | null> = {};
  const refused: string[] = [];
  for (const q of input.questions) {
    const a = answer(q);
    answers[q.name] = a;
    if (!a) refused.push(q.name);
  }
  return {
    answers,
    refused,
    model: typeof b.model === "string" ? b.model : model,
    usage: usageOf(b.usage),
    ms,
  };
}

// ---- HTTP ----

export function openaiDecisions(o: HttpJudgeOptions): Judge {
  const model = o.model ?? judgeDefaults.openaiDecisions.model;
  return httpJudge(o, {
    url: o.url ?? judgeDefaults.openaiDecisions.url,
    model,
    request: (input) =>
      decisionsRequest(model, input, o.preamble ?? judgePreamble),
    parse: parseDecisions,
  });
}

/** TypeSafe by default; pass OpenRouter's url (`https://openrouter.ai/api/alpha/decisions`) and model to use it there. */
export function systemOne(o: HttpJudgeOptions): Judge {
  const model = o.model ?? judgeDefaults.systemOne.model;
  return httpJudge(o, {
    url: o.url ?? judgeDefaults.systemOne.url,
    model,
    request: (input) =>
      systemOneRequest(model, input, o.preamble ?? judgePreamble),
    parse: parseSystemOne,
  });
}

function httpJudge(
  o: HttpJudgeOptions,
  w: {
    url: string;
    model: string;
    request(input: JudgeInput): unknown;
    parse(
      body: unknown,
      input: JudgeInput,
      model: string,
      ms: number,
    ): Judgment;
  },
): Judge {
  const doFetch = o.fetch ?? fetch;
  const timeoutMs = o.timeoutMs ?? judgeDefaults.http.timeoutMs;
  const retries = o.retries ?? judgeDefaults.http.retries;
  const backoff: readonly number[] =
    o.backoffMs ?? judgeDefaults.http.backoffMs;
  const deadlineMs = o.deadlineMs ?? judgeDefaults.http.deadlineMs;
  return {
    model: w.model,
    async judge(input, signal) {
      const payload = JSON.stringify(w.request(input));
      const started = Date.now();
      let last = new JudgeError("network");
      for (let attempt = 0; attempt <= retries; attempt++) {
        const left = deadlineMs - (Date.now() - started);
        if (left <= 0 || signal?.aborted) throw new JudgeError("timeout");
        const timeout = AbortSignal.timeout(Math.min(timeoutMs, left));
        const both = signal ? AbortSignal.any([signal, timeout]) : timeout;
        let retryAfter: number | null = null;
        try {
          const res = await doFetch(w.url, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${o.apiKey}`,
            },
            body: payload,
            signal: both,
          });
          if (res.ok) {
            let json: unknown;
            try {
              json = await res.json();
            } catch (e) {
              if (both.aborted) throw new JudgeError("timeout");
              if (e instanceof SyntaxError)
                throw new JudgeError("invalid", res.status);
              throw e;
            }
            return w.parse(json, input, w.model, Date.now() - started);
          }
          last = errorOf(res.status);
          const ra = Number(res.headers.get("retry-after"));
          if (Number.isFinite(ra) && ra > 0)
            retryAfter = Math.min(ra * 1000, 10_000);
          await res.body?.cancel().catch(() => undefined);
        } catch (e) {
          if (signal?.aborted) throw new JudgeError("timeout");
          if (e instanceof JudgeError) {
            if (e.kind === "invalid" || e.kind === "auth") throw e;
            last = e;
          } else last = new JudgeError(timeout.aborted ? "timeout" : "network");
        }
        if (last.kind === "auth" || last.kind === "invalid") throw last;
        if (attempt >= retries) throw last;
        await sleep(
          Math.min(
            retryAfter ?? backoff[attempt] ?? 4_000,
            Math.max(0, deadlineMs - (Date.now() - started)),
          ),
          signal,
        );
      }
      throw last;
    },
  };
}

function errorOf(status: number): JudgeError {
  if (status === 401 || status === 403) return new JudgeError("auth", status);
  if (status === 429) return new JudgeError("rate", status);
  if (status >= 500) return new JudgeError("server", status);
  return new JudgeError("invalid", status);
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
