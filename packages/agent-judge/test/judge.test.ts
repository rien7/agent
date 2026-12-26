import { describe, expect, test } from "bun:test";
import {
  JudgeError,
  judgePreamble,
  openaiDecisions,
  systemOne,
  transientJudgeError,
  yes,
} from "../src/index.ts";
import { scriptedJudge } from "../src/testing.ts";
import {
  type ContractScript,
  contractGood,
  contractInput,
  judgeContract,
} from "../src/testkit.ts";

type Reply = {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
};

function fakeFetch(replies: Reply[], seen: { url: string; body: unknown }[]) {
  return (async (url: string, init: RequestInit) => {
    seen.push({ url, body: JSON.parse(String(init.body)) });
    const r = replies.shift() ?? { status: 500 };
    return new Response(JSON.stringify(r.body ?? {}), {
      status: r.status,
      headers: r.headers ?? {},
    });
  }) as unknown as typeof fetch;
}

const decisionsBody = (script: ContractScript) =>
  script === "none"
    ? { answers: [] }
    : {
        model: "m",
        usage: { input_tokens: 30, output_tokens: 3 },
        answers: [
          { name: "act", type: "predicate", probability: 0.7 },
          {
            name: "which",
            type: "choice",
            choice: "a",
            confidence: 0.9,
            probabilities:
              script === "bad_choice"
                ? [{ value: "a", probability: 0.8 }]
                : [
                    { value: "a", probability: 0.8 },
                    { value: "none", probability: 0.2 },
                  ],
          },
          {
            name: "how",
            type: "score",
            score: script === "bad_score" ? 2 : 1,
            confidence: 0.5,
            probabilities: [
              { value: 0, label: "low", probability: 0.25 },
              { value: 1, label: "mid", probability: 0.5 },
              { value: 2, label: "high", probability: 0.25 },
            ],
          },
        ],
      };

const systemOneBody = (script: ContractScript) =>
  script === "none"
    ? { answers: {} }
    : {
        model: "m",
        answers: {
          act: { type: "noul", noul: 0.7 },
          which: {
            type: "choice",
            choice: "a",
            confidence: 0.9,
            probabilities:
              script === "bad_choice"
                ? { a: 0.8, none: 0.4 }
                : { a: 0.8, none: 0.2 },
          },
          how: {
            type: "score",
            score: script === "bad_score" ? 0.2 : 1,
            confidence: 0.5,
            probabilities: { "0": 0.25, "1": 0.5, "2": 0.25 },
          },
        },
      };

describe("contract", () => {
  judgeContract(test, (script) =>
    openaiDecisions({
      apiKey: "k",
      fetch: fakeFetch([{ status: 200, body: decisionsBody(script) }], []),
    }),
  );
  judgeContract(test, (script) =>
    systemOne({
      apiKey: "k",
      fetch: fakeFetch([{ status: 200, body: systemOneBody(script) }], []),
    }),
  );
  judgeContract(test, (script) =>
    scriptedJudge(() =>
      script === "none"
        ? {}
        : {
            ...contractGood,
            ...(script === "bad_choice" ? { which: null } : {}),
            ...(script === "bad_score" ? { how: null } : {}),
          },
    ),
  );
});

describe("providers", () => {
  test("the request carries the preamble, the instructions and the evidence as JSON", async () => {
    const seen: { url: string; body: unknown }[] = [];
    const j = openaiDecisions({
      apiKey: "k",
      fetch: fakeFetch([{ status: 200, body: decisionsBody("good") }], seen),
    });
    const out = await j.judge(contractInput);
    expect(seen[0]?.url).toBe("https://api.openai.com/v1/decisions");
    const body = seen[0]?.body as {
      input: { content: { type: string; text?: string; data?: unknown }[] }[];
      questions: { type: string; name: string }[];
    };
    expect(body.input[0]?.content[0]?.text).toBe(
      `${judgePreamble}\n\n${contractInput.instructions}`,
    );
    expect(body.input[0]?.content[1]).toEqual({
      type: "input_json",
      data: contractInput.evidence,
    });
    expect(body.questions.map((q) => q.type)).toEqual([
      "predicate",
      "choice",
      "score",
    ]);
    expect(out.usage).toEqual({ input: 30, output: 3 });
    expect(yes(out, "act")).toBe(0.7);

    const s1: { url: string; body: unknown }[] = [];
    await systemOne({
      apiKey: "k",
      fetch: fakeFetch([{ status: 200, body: systemOneBody("good") }], s1),
    }).judge(contractInput);
    expect(s1[0]?.body).toMatchObject({
      model: "jev-latest",
      state: { evidence: contractInput.evidence },
      questions: {
        act: { type: "noul" },
        which: { criteria: { a: "A", none: "neither" } },
        how: { criteria: ["low", "mid", "high"] },
      },
    });
  });

  test("rate limits and server errors are retried; auth is not", async () => {
    const seen: { url: string; body: unknown }[] = [];
    const j = openaiDecisions({
      apiKey: "k",
      backoffMs: [1, 1],
      fetch: fakeFetch(
        [
          { status: 429, headers: { "retry-after": "0" } },
          { status: 503 },
          { status: 200, body: decisionsBody("good") },
        ],
        seen,
      ),
    });
    expect(yes(await j.judge(contractInput), "act")).toBe(0.7);
    expect(seen).toHaveLength(3);

    const auth = openaiDecisions({
      apiKey: "k",
      fetch: fakeFetch([{ status: 401 }], []),
    });
    const e = await auth.judge(contractInput).catch((x) => x);
    expect(e).toBeInstanceOf(JudgeError);
    expect((e as JudgeError).kind).toBe("auth");
    expect(transientJudgeError(e)).toBe(false);
    expect(transientJudgeError(new JudgeError("rate"))).toBe(true);
  });
});
