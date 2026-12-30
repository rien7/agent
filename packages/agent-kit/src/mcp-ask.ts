/**
 * What a server asks during a call (`elicitation/create`), put to a person:
 * through the host's `approve`, as a question (`kind: "question"`) with the
 * form it belongs to.
 *
 * - Only `approve`'s `answer` accepts a form. Whatever else happens declines
 *   it: nobody to ask, no answer in time, an `approve` that just says yes.
 * - A form is of a call under way. Which one is not said by the protocol:
 *   with several of this agent's, the request does not name one, and the
 *   time of all of them stands still.
 * - One form is shown at a time, and all of a call's forms together get
 *   `waitMs`: a server cannot keep a call, or a person, busy for longer.
 * - What a person enters goes to the server and nowhere else. Events have
 *   the fields' names, never an answer.
 */

import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { maskTokens } from "@rien7/agent-tools";
import {
  type FormContent,
  FormError,
  fillForm,
  formFields,
  formQuestions,
} from "./mcp-form.ts";
import { isObject, isString } from "./shape.ts";
import type {
  Approve,
  QuestionAnswer,
  QuestionForm,
  TurnScope,
} from "./types.ts";

/** What the server gets (`ElicitResult`). */
export type FormAnswer =
  | { action: "accept"; content: FormContent }
  | { action: "decline" };

/** Why a form was declined, when it was not a person who did. */
export type DeclineReason =
  /** URL mode: the kit opens no page for a server. */
  | "url"
  /** No call of this agent's is under way that it could belong to. */
  | "no_call"
  /** No `approve`, or one that did not take it. */
  | "nobody"
  /** No answer in time, or the call was over first. */
  | "unanswered";

export type FormEvent =
  | { kind: "form_asked"; tool?: string; fields: string[] }
  | {
      kind: "form_answered";
      tool?: string;
      action: "accept" | "decline";
      reason?: DeclineReason;
      ms: number;
    };

/** A call while it is under way. */
export interface AskingCall {
  id: string;
  tool: string;
  scope: TurnScope;
  /** Its time stands still until what this returns is called. */
  pause(): () => void;
}

export interface FormAsker {
  /** The call can be asked about from now, until what this returns is called. */
  enter(call: AskingCall): () => void;
  ask(params: unknown, signal: AbortSignal): Promise<FormAnswer>;
}

/** Most characters of a server's message that are shown. */
const MESSAGE = 4_000;
const DECLINE: FormAnswer = { action: "decline" };

interface UnderWay {
  call: AskingCall;
  over: AbortController;
  /** Until when its forms may be answered: from its first one. */
  until?: number;
}

export function formAsker(o: {
  server: string;
  approve?: Approve | undefined;
  /** How long all the forms of one call may be open. */
  waitMs: number;
  tell(e: FormEvent): void;
  /** What was entered and is not to be seen anywhere: a secret field's, or token-shaped. */
  secret(value: string): void;
}): FormAsker {
  const calls = new Set<UnderWay>();
  let last: Promise<unknown> = Promise.resolve();
  let seq = 0;

  return {
    enter(call) {
      const mine: UnderWay = { call, over: new AbortController() };
      calls.add(mine);
      return () => {
        calls.delete(mine);
        mine.over.abort();
      };
    },

    async ask(params, signal) {
      const began = Date.now();
      const p = isObject(params) ? params : {};
      const mine = [...calls];
      const one = mine.length === 1 ? mine[0]?.call : undefined;
      const of = one ? { tool: one.tool } : {};
      const done = (answer: FormAnswer, reason?: DeclineReason) => {
        o.tell({
          kind: "form_answered",
          ...of,
          action: answer.action,
          ...(reason ? { reason } : {}),
          ms: Date.now() - began,
        });
        return answer;
      };
      if (p.mode === "url") return done(DECLINE, "url");
      const fields = formFields(p.requestedSchema);
      if (!fields || !isString(p.message) || (p.mode ?? "form") !== "form")
        throw new McpError(
          ErrorCode.InvalidParams,
          "a message and a flat form of strings, numbers, booleans and choices is what can be asked for",
        );
      const recent = mine.at(-1)?.call;
      if (!recent) return done(DECLINE, "no_call");
      // Of one of several runs' calls, and nobody knows whose: what one run does is not shown where another asks.
      const newest = mine.every((c) => c.call.scope.run === recent.scope.run)
        ? recent
        : mine.filter((c) => c.call.scope.run === undefined).at(-1)?.call;
      if (!newest) return done(DECLINE, "nobody");
      const { approve } = o;
      if (!approve) return done(DECLINE, "nobody");

      for (const c of mine) c.until ??= began + o.waitMs;
      const until = Math.min(...mine.map((c) => c.until ?? began));
      const resume = mine.map((c) => c.call.pause());
      // Over: answered, too late, withdrawn by the server, or no call is left that it could be of.
      const over = new AbortController();
      const end = () => over.abort();
      const timer = setTimeout(end, Math.max(0, until - began));
      const left = () => {
        if (mine.every((c) => c.over.signal.aborted)) end();
      };
      for (const c of mine) c.over.signal.addEventListener("abort", left);
      if (signal.aborted || until <= Date.now()) end();
      else signal.addEventListener("abort", end, { once: true });

      const form: QuestionForm = {
        server: o.server,
        message: (p.message as string).slice(0, MESSAGE),
        schema: p.requestedSchema as QuestionForm["schema"],
        ...(one ? { call: { id: one.id, tool: one.tool } } : {}),
      };
      const open = () =>
        new Promise<{ answer: FormAnswer; reason?: DeclineReason }>(
          (resolve) => {
            const none = (reason: DeclineReason) =>
              resolve({ answer: DECLINE, reason });
            if (over.signal.aborted) return none("unanswered");
            over.signal.addEventListener("abort", () => none("unanswered"), {
              once: true,
            });
            o.tell({
              kind: "form_asked",
              ...of,
              fields: fields.map((f) => f.name),
            });
            let settled = false;
            const answer = async (a: QuestionAnswer) => {
              if (settled || over.signal.aborted) return;
              if ("declined" in a) {
                settled = true;
                return resolve({ answer: DECLINE });
              }
              const filled = fillForm(fields, a.answers);
              if ("issues" in filled) throw new FormError(filled.issues);
              settled = true;
              for (const f of fields) {
                const v = filled.content[f.name];
                for (const x of Array.isArray(v) ? v : [v])
                  if (
                    x !== undefined &&
                    typeof x !== "boolean" &&
                    (f.secret || maskTokens(String(x)) !== String(x))
                  )
                    o.secret(String(x));
              }
              resolve({
                answer: { action: "accept", content: filled.content },
              });
            };
            void Promise.resolve()
              .then(() =>
                approve({
                  kind: "question",
                  agent: newest.scope.agent,
                  turn: newest.scope,
                  requestId: `form:${newest.id}:${seq++}`,
                  type: "elicitation",
                  questions: formQuestions(fields),
                  form,
                  signal: over.signal,
                  answer,
                }),
              )
              .then(
                (d) => {
                  // Yes is no answer to a form.
                  if (d === "deny") resolve({ answer: DECLINE });
                  else if (d === "allow") none("nobody");
                },
                () => none("nobody"),
              );
          },
        );
      const turn = last.then(open);
      last = turn.catch(() => undefined);
      try {
        const r = await turn;
        return done(r.answer, r.reason);
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", end);
        end();
        for (const f of resume) f();
      }
    },
  };
}
