/**
 * An `approve` that asks people through the inbox (`./asks.ts`): every hold
 * becomes an ask entry in a stream with people, written by a system member,
 * delivered like any entry; the answer is a person's ordinary reply. What
 * was decided is read off the record when it is needed; nothing else keeps
 * it.
 *
 * - Where: `request.where` (a crew sends its workers' to the task's origin),
 *   else the turn's stream. A stream nobody may answer in is a `deny`.
 * - Who: `who(request, stream)`, else the stream's people. Agents never
 *   answer: an approval is a person's call.
 * - Held tool calls do not wait (beyond `waitMs`): the call fails `held`.
 *   The ask mentions the requester, so the reply to it wakes it where it was
 *   asked in its own stream; asked elsewhere, it is told in its own stream.
 *   It calls again: the decision is read from the record then, once. "Always"
 *   grants the tool to the principal (not for `everyTime` holds).
 * - "Deny and stop" refuses and stops the requester's work: asked elsewhere
 *   with a stop mark (a crew's task), an entry in its own stream (the record,
 *   so it holds across restarts); else its `stop` (its running turn).
 * - Runtime requests wait in the runtime: the decision goes to it as it
 *   arrives; one it no longer waits on is closed (an edit of the ask).
 *
 * `store` keeps lasting grants and which ask stands for a held call (an
 * index into the record; lost, the call is asked again): pass a durable
 * one (`prefixKv(store, "approvals/")`). The runtime requests being waited
 * on live in memory, as the runtime's wait does; those a previous process
 * left open are closed at creation (`ready`).
 *
 * Replies are read by an inbox consumer (`approvals/<member>`): one given
 * while no process ran is acted on when the next one starts, before the
 * asks still open are closed.
 */

import type { Inbox, Member, StreamState } from "@rien7/agent-inbox";
import { type AskAnswer, redact, summary } from "@rien7/agent-tools";
import {
  type AskData,
  type AskOption,
  askAt,
  askBody,
  asksIn,
  type Decision,
} from "./asks.ts";
import { kitDefaults } from "./defaults.ts";
import { postAs } from "./post.ts";
import type {
  ApprovalRequest,
  Approve,
  KeyValue,
  QuestionAnswer,
  RuntimeQuestion,
} from "./types.ts";

type ToolRequest = Extract<ApprovalRequest, { kind: "tool" }>;
type Answered = Extract<Decision, { state: "answered" }>;

/** What asks say; every text can be replaced. */
export interface ApprovalText {
  tool(r: ToolRequest, input: string): string;
  runtime(r: Extract<ApprovalRequest, { kind: "runtime" }>): string;
  question(r: Extract<ApprovalRequest, { kind: "question" }>): string;
  /** What the model reads for a held call while a person is asked. */
  held(reason: string): string;
  /** Told to the requester in its own stream when it was asked elsewhere: its held call was answered. */
  answered(tool: string, decision: "allow" | "deny"): string;
  /** The ask's last line once answered. */
  outcome(label: string, by: string): string;
  closed: string;
  /** In the requester's stream while it is asked elsewhere. */
  waiting(title: string): string;
  /** In the requester's stream: a runtime request or question asked elsewhere was answered. */
  replied(label: string): string;
  /** In the requester's stream: what it asked for was refused and its work there stopped. */
  stopped(title: string): string;
  options: { once: string; always: string; deny: string; stop: string };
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
  held: (reason) =>
    `${reason}. A person was asked. Do not call it again or work around it until they answer; you are told when they do, then call it again.`,
  answered: (tool, d) =>
    d === "allow"
      ? `The held call to ${tool} was allowed: call it again.`
      : `The held call to ${tool} was refused.`,
  outcome: (label, by) => `${label} · ${by}`,
  closed: "No longer waiting for an answer.",
  waiting: (t) => `Waiting for a person's answer: ${t}`,
  replied: (l) => `Answered: ${l}`,
  stopped: (t) => `Refused, and stopped: ${t}`,
  options: {
    once: "Allow",
    always: "Always allow",
    deny: "Deny",
    stop: "Deny and stop",
  },
};

export interface InboxApproveOptions {
  inbox: Inbox;
  /** Member ids who may answer; undefined: the stream's people. */
  who?: (
    request: ApprovalRequest,
    stream: StreamState,
  ) => readonly string[] | undefined;
  /** Lasting grants and held calls' asks; default in memory. Pass a durable one (the kit's `kv`) to keep them across restarts. */
  store?: KeyValue;
  /** How long an answer to a held call stays good for its retry. Default: kitDefaults.approvals.onceMs. */
  onceMs?: number;
  /** Wait this long for an answer before a held call fails `held` (someone may be right there). Default: kitDefaults.approvals.waitMs. */
  waitMs?: number;
  /** Who writes asks. Default: kitDefaults.approvals.member. */
  member?: Member;
  text?: Partial<ApprovalText>;
  now?: () => number;
  id?: () => string;
}

export interface InboxApprover {
  approve: Approve;
  /** Asks something in this process waits on (runtime requests, calls inside `waitMs`), by id. */
  open(): string[];
  /** Settles once replies given while no process ran are read and the runtime requests a previous process left open are closed (nobody can answer them now). */
  ready: Promise<void>;
  close(): void;
}

interface Posted {
  ask: AskData;
  stream: string;
  seq: number;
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
    ...kitDefaults.approvals.member,
  };
  const now = options.now ?? Date.now;
  const onceMs = options.onceMs ?? kitDefaults.approvals.onceMs;
  const waitMs = options.waitMs ?? kitDefaults.approvals.waitMs;
  const mem = new Map<string, unknown>();
  const store: KeyValue = options.store ?? {
    get: async (k) => mem.get(k),
    put: async (k, v) => void mem.set(k, v),
  };
  let n = 0;
  const newId =
    options.id ?? (() => `ask-${Date.now().toString(36)}${(++n).toString(36)}`);
  /** Who acts on a decision as it arrives: runtime requests, and held calls inside `waitMs`. */
  const live = new Map<string, (d: Answered) => Promise<void>>();
  /** Who stops the requester of a held call, while this process remembers it. */
  const stoppers = new Map<string, (by: string) => Promise<void>>();

  const grantKey = (principal: string, what: string) =>
    `always|${principal}|${what}`;
  const heldKey = (r: ToolRequest) =>
    `held|${r.principal ?? r.agent}|${r.tool.name}|${hash(stable(r.call.input))}`;

  const choices = (lasting: boolean, stoppable: boolean): AskOption[] => [
    { id: "allow", label: text.options.once },
    ...(lasting ? [{ id: "always", label: text.options.always }] : []),
    { id: "deny", label: text.options.deny },
    ...(stoppable ? [{ id: "stop", label: text.options.stop }] : []),
  ];
  const stoppable = (r: ApprovalRequest) =>
    r.stop !== undefined || r.waitMarks?.stopped !== undefined;
  const refused = (d: Answered) => d.choice === "deny" || d.choice === "stop";

  /** "Deny and stop": the mark in the requester's stream when it has one, else its `stop`. */
  async function stopFor(
    ask: AskData,
    d: Answered,
    stop: ((by: string) => Promise<void>) | undefined,
  ) {
    if (ask.home?.stopped)
      await postAs(
        inbox,
        ask.home.stream,
        member,
        {
          text: text.stopped(ask.title),
          data: { ...ask.home.stopped, by: d.by },
        },
        undefined,
        { kind: "event" },
      );
    else {
      if (ask.home) await tellHome(ask, text.stopped(ask.title), false);
      await stop?.(d.by);
    }
  }
  const labelOf = (ask: AskData, d: Answered) =>
    ask.options.find((o) => o.id === d.choice)?.label ?? d.text ?? "";

  async function post(
    r: ApprovalRequest,
    ask: Omit<AskData, "id" | "for" | "who" | "home">,
    id = newId(),
  ): Promise<Posted | null> {
    const stream = r.where ?? r.turn?.stream;
    if (!stream) return null;
    const st = await inbox.stream(stream);
    if (!st) return null;
    const who = options.who?.(r, st);
    if (who ? who.length === 0 : !st.members.some((m) => m.kind === "person"))
      return null;
    const home = r.turn?.stream;
    const away = home !== undefined && home !== stream ? home : undefined;
    const data: AskData = {
      ...ask,
      id,
      for: r.agent,
      ...(who ? { who: [...who] } : {}),
      ...(away
        ? {
            home: {
              stream: away,
              ...(r.waitMarks ? { resumed: r.waitMarks.resumed(id) } : {}),
              ...(r.waitMarks?.stopped
                ? { stopped: r.waitMarks.stopped(id) }
                : {}),
            },
          }
        : {}),
    };
    const e = await postAs(inbox, stream, member, askBody(data), undefined, {
      kind: "event",
      // The reply to it is for the requester (it wakes it where it is a member).
      mentions: [r.agent],
    });
    if (!e) return null;
    if (away)
      await postAs(
        inbox,
        away,
        member,
        {
          text: text.waiting(data.title),
          ...(r.waitMarks ? { data: r.waitMarks.waiting(id) } : {}),
        },
        undefined,
        { kind: "event" },
      );
    return { ask: data, stream, seq: e.seq };
  }

  /** Show how the ask ended, on the ask itself (channels edit it, buttons go). */
  const mark = (p: Posted, done: "answered" | "closed", status: string) =>
    postAs(
      inbox,
      p.stream,
      member,
      askBody({ ...p.ask, done }, status),
      undefined,
      { kind: "edit", target: p.seq },
    );

  /** Tell the requester in its own stream, when it was asked elsewhere. */
  const tellHome = (ask: AskData, said: string, wake: boolean) =>
    ask.home
      ? postAs(
          inbox,
          ask.home.stream,
          member,
          {
            text: said,
            ...(ask.home.resumed ? { data: ask.home.resumed } : {}),
          },
          undefined,
          wake ? { mentions: [ask.for] } : { kind: "event" },
        )
      : Promise.resolve(null);

  async function settleTool(
    r: ToolRequest,
    d: Answered,
  ): Promise<"allow" | "deny"> {
    await store.put(heldKey(r), null);
    if (refused(d)) return "deny";
    if (d.choice === "always" && !r.everyTime)
      await store.put(
        grantKey(r.principal ?? r.agent, `tool:${r.tool.name}`),
        true,
      );
    return "allow";
  }

  /** Resolve with the decision if one arrives within `ms`. */
  const within = (id: string, ms: number, signal: AbortSignal) =>
    new Promise<Answered | null>((resolve) => {
      const take = async (d: Answered) => done(d);
      const timer = setTimeout(() => done(null), ms);
      function done(d: Answered | null) {
        clearTimeout(timer);
        if (live.get(id) === take) live.delete(id);
        resolve(d);
      }
      live.set(id, take);
      signal.addEventListener("abort", () => done(null), { once: true });
    });

  async function tool(r: ToolRequest): Promise<AskAnswer> {
    const principal = r.principal ?? r.agent;
    if (
      !r.everyTime &&
      (await store.get(grantKey(principal, `tool:${r.tool.name}`)))
    )
      return "allow";
    const held = { pending: text.held(r.reason) };
    const h = (await store.get(heldKey(r))) as
      | { stream: string; seq: number }
      | null
      | undefined;
    if (h) {
      const s = await askAt(inbox, h.stream, h.seq);
      const d = s?.decision;
      if (d?.state === "open") return held;
      if (d?.state === "answered" && now() - Date.parse(d.at) <= onceMs)
        return settleTool(r, d);
      // Closed, gone or stale: ask again.
      await store.put(heldKey(r), null);
    }
    const input = summary(redact(r.tool.input, r.call.input), 200);
    const p = await post(r, {
      kind: "tool",
      tool: r.tool.name,
      title: text.tool(r, input),
      options: choices(!r.everyTime, stoppable(r)),
    });
    if (!p) return "deny";
    await store.put(heldKey(r), { stream: p.stream, seq: p.seq });
    if (waitMs > 0) {
      const d = await within(p.ask.id, waitMs, r.signal);
      if (d) {
        const decided = await settleTool(r, d);
        if (d.choice === "stop") await stopFor(p.ask, d, r.stop);
        return decided;
      }
    }
    if (r.stop) stoppers.set(p.ask.id, r.stop);
    return held;
  }

  const closeOn = (signal: AbortSignal, p: Posted) =>
    signal.addEventListener(
      "abort",
      () => {
        if (!live.delete(p.ask.id)) return;
        void mark(p, "closed", text.closed)
          .then(() => tellHome(p.ask, text.closed, false))
          .catch(() => undefined);
      },
      { once: true },
    );

  async function runtime(r: Extract<ApprovalRequest, { kind: "runtime" }>) {
    const principal = r.principal ?? r.agent;
    const what = `runtime:${r.ask.tool ?? r.type}`;
    if (await store.get(grantKey(principal, what))) return "allow" as const;
    // Waited on from before it is posted, so the start-up sweep leaves it.
    const id = newId();
    live.set(id, async (d) => {
      if (d.choice === "always")
        await store.put(grantKey(principal, what), true);
      await r.answer(refused(d) ? "deny" : "allow");
      if (d.choice === "stop" && p) await stopFor(p.ask, d, r.stop);
    });
    const p = await post(
      r,
      {
        kind: "approval",
        title: text.runtime(r),
        options: choices(true, stoppable(r)),
      },
      id,
    );
    if (!p) {
      live.delete(id);
      return "deny" as const;
    }
    closeOn(r.signal, p);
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
    const id = newId();
    live.set(id, async (d) => {
      const label = opts.find((o) => o.id === d.choice)?.label;
      const answer: QuestionAnswer = {
        answers: Object.fromEntries(
          qs.map((q) => [
            q.id,
            label !== undefined
              ? { selected: [label] }
              : { text: d.text ?? "" },
          ]),
        ),
      };
      await r.answer(answer);
    });
    const p = await post(
      r,
      {
        kind: "question",
        title: text.question(r),
        options: opts,
        ...(opts.length === 0 || only?.allowOther ? { text: true } : {}),
      },
      id,
    );
    if (!p) {
      live.delete(id);
      return "deny" as const;
    }
    closeOn(r.signal, p);
    return "pending" as const;
  }

  /** A reply that decides one of our asks: show it, act on it, tell the requester if elsewhere. */
  async function onReply(stream: string, seq: number, replyTo: number) {
    const s = await askAt(inbox, stream, replyTo);
    if (!s || s.by !== member.id || s.ask.done) return;
    const d = s.decision;
    if (d.state !== "answered" || d.seq !== seq) return;
    const p: Posted = { ask: s.ask, stream, seq: s.seq };
    const label = labelOf(s.ask, d);
    await mark(p, "answered", text.outcome(label, d.by));
    const act = live.get(s.ask.id);
    live.delete(s.ask.id);
    const stop = stoppers.get(s.ask.id);
    stoppers.delete(s.ask.id);
    await act?.(d);
    if (s.ask.kind !== "tool") {
      if (d.choice !== "stop")
        await tellHome(s.ask, text.replied(label), false);
    }
    // A held call that waited for it went through already.
    else if (!act) {
      if (d.choice === "stop") await stopFor(s.ask, d, stop);
      else
        await tellHome(
          s.ask,
          text.answered(s.ask.tool ?? "", refused(d) ? "deny" : "allow"),
          true,
        );
    }
  }

  const replies = inbox.consume(`approvals/${member.id}`, async (e) => {
    if (e.kind !== "message" || e.replyTo === undefined) return;
    if (e.author.kind === "system" || e.author.kind === "agent") return;
    await onReply(e.stream, e.seq, e.replyTo);
  });

  // A runtime's wait does not survive its process: what an earlier one left open is closed.
  const ready = replies.ready
    .then(async () => {
      for (const st of await inbox.streams(member.id))
        for (const s of await asksIn(inbox, st.id)) {
          if (s.by !== member.id || s.ask.kind === "tool") continue;
          if (s.decision.state !== "open" || live.has(s.ask.id)) continue;
          const p: Posted = { ask: s.ask, stream: st.id, seq: s.seq };
          await mark(p, "closed", text.closed);
          await tellHome(s.ask, text.closed, false);
        }
    })
    .catch(() => undefined);

  return {
    ready,
    approve: async (r) =>
      r.kind === "tool"
        ? tool(r)
        : r.kind === "runtime"
          ? runtime(r)
          : question(r),
    open: () => [...live.keys()],
    close: () => replies.close(),
  };
}
