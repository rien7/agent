/**
 * An `approve` that asks people through the inbox (`@rien7/agent-inbox`
 * asks): every hold becomes an ask entry in a stream with people, written
 * by a system member, so it reaches channels like any entry; the answer is
 * an entry replying to it.
 *
 * - Where: `request.where` (a crew sends its workers' to the task's origin),
 *   else the turn's stream. A stream nobody may answer in is a `deny`.
 * - Who: `who(request, stream)`, else the stream's people. Agents never
 *   answer: an approval is a person's call.
 * - Held tool calls do not wait: `pending` now (the call fails `held`); the
 *   answer grants or refuses that call once, and wakes the agent (an event
 *   for it in its turn's stream when the ask was elsewhere), which calls
 *   again. "Always" grants the tool to the principal.
 * - Runtime requests wait in the runtime: the answer goes to it; one it no
 *   longer waits on is closed.
 *
 * Grants live in `store` (default in memory); open asks live in memory, as
 * the runtime requests they stand for do.
 */

import {
  type AnswerData,
  type AskData,
  type AskOption,
  askBody,
  type Inbox,
  type Member,
  mayAnswer,
  readAnswer,
  type StreamState,
} from "@rien7/agent-inbox";
import { redact, summary } from "@rien7/agent-tools";
import { postAs } from "./post.ts";
import type {
  ApprovalRequest,
  Approve,
  KeyValue,
  QuestionAnswer,
  RuntimeDecision,
  RuntimeQuestion,
} from "./types.ts";

/** What asks say; every text can be replaced. */
export interface ApprovalText {
  tool(r: Extract<ApprovalRequest, { kind: "tool" }>, input: string): string;
  runtime(r: Extract<ApprovalRequest, { kind: "runtime" }>): string;
  question(r: Extract<ApprovalRequest, { kind: "question" }>): string;
  /** The event that tells an agent elsewhere how its held call was answered. */
  answered(tool: string, decision: "allow" | "deny"): string;
  closed: string;
  /** In the requester's stream while it is asked elsewhere. */
  waiting(title: string): string;
  /** In the requester's stream: a runtime request or question was answered. */
  replied(label: string): string;
  options: { once: string; always: string; deny: string };
}

const where = (r: ApprovalRequest) =>
  r.context ? `${r.context} · ${r.agent}` : r.agent;

export const defaultApprovalText: ApprovalText = {
  tool: (r, input) =>
    `${where(r)} asks to call ${r.tool.name}${input ? ` ${input}` : ""}: ${r.reason}`,
  runtime: (r) =>
    `${where(r)} asks to ${r.ask.text ?? (r.ask.tool ? `use ${r.ask.tool}` : r.type)}`,
  question: (r) =>
    `${where(r)} asks: ${r.questions.map((q) => q.question).join(" / ")}`,
  answered: (tool, d) =>
    d === "allow"
      ? `The held call to ${tool} was allowed: call it again.`
      : `The held call to ${tool} was refused.`,
  closed: "No longer waiting for an answer.",
  waiting: (t) => `Waiting for a person's answer: ${t}`,
  replied: (l) => `Answered: ${l}`,
  options: { once: "Allow", always: "Always allow", deny: "Deny" },
};

export interface InboxApproveOptions {
  inbox: Inbox;
  /** Member ids who may answer; undefined: the stream's people. */
  who?: (
    request: ApprovalRequest,
    stream: StreamState,
  ) => readonly string[] | undefined;
  /** Grants; default in memory. */
  store?: KeyValue;
  /** How long an answer to a held call stays good for its retry; default 1 h. */
  onceMs?: number;
  /** Who writes asks; default `{ id: "approvals", kind: "system", name: "approvals" }`. */
  member?: Member;
  text?: Partial<ApprovalText>;
  now?: () => number;
  id?: () => string;
}

export interface InboxApprover {
  approve: Approve;
  /** Open asks, by id. */
  open(): string[];
  close(): void;
}

interface Open {
  ask: AskData;
  stream: string;
  seq: number;
  /** The requester's own stream, when asked elsewhere. */
  home?: string;
  /** Act on the answer; what the requester is told. */
  resolve(answer: AnswerData): Promise<string>;
}

const stable = (v: unknown): string =>
  v === null || typeof v !== "object"
    ? (JSON.stringify(v) ?? "null")
    : Array.isArray(v)
      ? `[${v.map(stable).join(",")}]`
      : `{${Object.keys(v as object)
          .sort()
          .map(
            (k) =>
              `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`,
          )
          .join(",")}}`;

function hash(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

export function inboxApprove(options: InboxApproveOptions): InboxApprover {
  const { inbox } = options;
  const text: ApprovalText = { ...defaultApprovalText, ...options.text };
  const member: Member = options.member ?? {
    id: "approvals",
    kind: "system",
    name: "approvals",
  };
  const now = options.now ?? Date.now;
  const onceMs = options.onceMs ?? 3_600_000;
  const mem = new Map<string, unknown>();
  const store: KeyValue = options.store ?? {
    get: async (k) => mem.get(k),
    put: async (k, v) => void mem.set(k, v),
  };
  let n = 0;
  const newId =
    options.id ?? (() => `ask-${Date.now().toString(36)}${(++n).toString(36)}`);
  const open = new Map<string, Open>();
  /** Held calls with an ask out: fingerprint → ask id. */
  const asked = new Map<string, string>();

  const grantKey = (principal: string, what: string) =>
    `always|${principal}|${what}`;
  const fingerprint = (r: Extract<ApprovalRequest, { kind: "tool" }>) =>
    `${r.principal ?? r.agent}|${r.tool.name}|${hash(stable(r.call.input))}`;

  async function post(
    r: ApprovalRequest,
    ask: Omit<AskData, "id" | "for" | "who">,
    resolve: Open["resolve"],
  ): Promise<string | null> {
    const stream = r.where ?? r.turn?.stream;
    if (!stream) return null;
    const st = await inbox.stream(stream);
    if (!st) return null;
    const who = options.who?.(r, st);
    if (who ? who.length === 0 : !st.members.some((m) => m.kind === "person"))
      return null;
    const data: AskData = {
      ...ask,
      id: newId(),
      for: r.agent,
      ...(who ? { who: [...who] } : {}),
    };
    const e = await postAs(inbox, stream, member, askBody(data), undefined, {
      kind: "event",
    });
    if (!e) return null;
    // Asked away from the requester's own stream: tell it there; its work waits.
    const home = r.turn?.stream;
    const away = home !== undefined && home !== stream ? home : undefined;
    open.set(data.id, {
      ask: data,
      stream,
      seq: e.seq,
      ...(away ? { home: away } : {}),
      resolve,
    });
    if (away)
      await postAs(
        inbox,
        away,
        member,
        {
          text: text.waiting(data.title),
          data: { ask_pending: { ask: data.id, for: r.agent, stream } },
        },
        undefined,
        { kind: "event" },
      );
    return data.id;
  }

  /** The answer, in the requester's own stream when it was asked elsewhere (wakes it for a held call). */
  const mirror = (o: Open, a: AnswerData, said: string) =>
    o.home
      ? postAs(
          inbox,
          o.home,
          member,
          { text: said, data: { answer: { ...a } } },
          undefined,
          { kind: "event" },
        )
      : Promise.resolve(null);

  const choices = (): AskOption[] => [
    { id: "allow", label: text.options.once },
    { id: "always", label: text.options.always },
    { id: "deny", label: text.options.deny },
  ];

  const closeOn = (signal: AbortSignal, id: string) =>
    signal.addEventListener(
      "abort",
      () => {
        const o = open.get(id);
        if (!o) return;
        open.delete(id);
        const body = {
          text: text.closed,
          data: {
            ask_closed: { ask: id, for: o.ask.for, reason: "not waiting" },
          },
        };
        void postAs(inbox, o.stream, member, body, undefined, {
          kind: "event",
          replyTo: o.seq,
        })
          .then(() =>
            o.home
              ? postAs(inbox, o.home, member, body, undefined, {
                  kind: "event",
                })
              : null,
          )
          .catch(() => undefined);
      },
      { once: true },
    );

  async function tool(r: Extract<ApprovalRequest, { kind: "tool" }>) {
    const principal = r.principal ?? r.agent;
    if (await store.get(grantKey(principal, `tool:${r.tool.name}`)))
      return "allow" as const;
    const fp = fingerprint(r);
    const once = (await store.get(`once|${fp}`)) as
      | { decision: "allow" | "deny"; until: number }
      | undefined;
    if (once && once.until > now()) {
      await store.put(`once|${fp}`, null);
      return once.decision;
    }
    if (asked.has(fp)) return "pending" as const;
    const input = summary(redact(r.tool.input, r.call.input), 200);
    const id = await post(
      r,
      { kind: "tool", title: text.tool(r, input), options: choices() },
      async (a) => {
        asked.delete(fp);
        const decision = a.choice === "deny" ? "deny" : "allow";
        if (a.choice === "always")
          await store.put(grantKey(principal, `tool:${r.tool.name}`), true);
        await store.put(`once|${fp}`, { decision, until: now() + onceMs });
        return text.answered(r.tool.name, decision);
      },
    );
    if (!id) return "deny" as const;
    asked.set(fp, id);
    return "pending" as const;
  }

  async function runtime(r: Extract<ApprovalRequest, { kind: "runtime" }>) {
    const principal = r.principal ?? r.agent;
    const what = `runtime:${r.ask.tool ?? r.type}`;
    if (await store.get(grantKey(principal, what))) return "allow" as const;
    const id = await post(
      r,
      { kind: "approval", title: text.runtime(r), options: choices() },
      async (a) => {
        const d: RuntimeDecision = a.choice === "deny" ? "deny" : "allow";
        if (a.choice === "always")
          await store.put(grantKey(principal, what), true);
        await r.answer(d);
        return text.replied(
          choices().find((c) => c.id === a.choice)?.label ?? d,
        );
      },
    );
    if (!id) return "deny" as const;
    closeOn(r.signal, id);
    return "pending" as const;
  }

  async function question(r: Extract<ApprovalRequest, { kind: "question" }>) {
    const qs = r.questions;
    const only: RuntimeQuestion | undefined =
      qs.length === 1 && !qs[0]?.multiSelect ? qs[0] : undefined;
    const opts: AskOption[] = (only?.options ?? []).map((o, i) => ({
      id: String(i + 1),
      label: o.label,
    }));
    const id = await post(
      r,
      {
        kind: "question",
        title: text.question(r),
        options: opts,
        ...(opts.length === 0 || only?.allowOther ? { text: true } : {}),
      },
      async (a) => {
        const label = opts.find((o) => o.id === a.choice)?.label;
        const answer: QuestionAnswer = {
          answers: Object.fromEntries(
            qs.map((q) => [
              q.id,
              label !== undefined
                ? { selected: [label] }
                : { text: a.text ?? "" },
            ]),
          ),
        };
        await r.answer(answer);
        return text.replied(label ?? a.text ?? "");
      },
    );
    if (!id) return "deny" as const;
    closeOn(r.signal, id);
    return "pending" as const;
  }

  const off = inbox.on((ev) => {
    if (ev.kind !== "appended" || ev.entry.replyTo === undefined) return;
    for (const [id, o] of open) {
      if (o.stream !== ev.stream.id || o.seq !== ev.entry.replyTo) continue;
      const a = readAnswer(o.ask, o.seq, {
        kind: ev.entry.kind,
        text: ev.entry.body.text,
        ...(ev.entry.body.data ? { data: ev.entry.body.data } : {}),
        replyTo: ev.entry.replyTo,
        author: ev.entry.author,
      });
      if (!a || !mayAnswer(o.ask, ev.entry.author, ev.stream.members)) continue;
      open.delete(id);
      const answer = { ...a, by: ev.entry.author.id };
      void o
        .resolve(answer)
        .then((said) => mirror(o, answer, said))
        .catch(() => undefined);
    }
  });

  return {
    approve: async (r) =>
      r.kind === "tool"
        ? tool(r)
        : r.kind === "runtime"
          ? runtime(r)
          : question(r),
    open: () => [...open.keys()],
    close: off,
  };
}
