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
 *   grants the tool to the principal, as it is answered (not for `everyTime`
 *   holds; for what an `onlyFor` hold names, with that alone): a record of who
 *   gave it, when and on which ask (`grants`),
 *   which can be taken back (`revoke`).
 * - A hold with `apply: "on_answer"` needs no second call: the held call is
 *   kept with its ask, and an allowing answer has the agent run it (`applies`)
 *   and be told the outcome. Answered while the agent was away, that happens
 *   when it starts. One not run within `applyMs` of being held expires: its
 *   ask is closed, and the agent told so. So does one whose requester was
 *   stopped (a crew's task cancelled), by whoever: its stop mark in its own
 *   stream says so.
 * - One answer covers the call: when several policies hold it, a person is
 *   asked once.
 * - "Deny and stop" refuses and stops the requester's work: asked elsewhere
 *   with a stop mark (a crew's task), an entry in its own stream (the record,
 *   so it holds across restarts); else its `stop` (its running turn). Work
 *   that ended before that entry was written is not stopped: it is told of
 *   the refusal, as of any.
 * - Runtime requests wait in the runtime: the decision goes to it as it
 *   arrives; one it no longer waits on is closed (an edit of the ask).
 *
 * `store` keeps lasting grants, which ask stands for a held call (an index
 * into the record; lost, the call is asked again) and the calls to be run on
 * their answer, with their input: pass a durable
 * one (`prefixKv(store, "approvals/")`). The runtime requests being waited
 * on live in memory, as the runtime's wait does; those a previous process
 * left open are closed at creation (`ready`).
 *
 * Replies are read by an inbox consumer (`approvals/<member>`): one given
 * while no process ran is acted on when the next one starts, before the
 * asks still open are closed.
 */

import { createHash } from "node:crypto";
import {
  type Entry,
  type Inbox,
  InboxError,
  type Member,
  type StreamState,
} from "@rien7/agent-inbox";
import {
  type AskAnswer,
  maskTokens,
  redact,
  summary,
} from "@rien7/agent-tools";
import {
  type AskData,
  type AskOption,
  askAt,
  askBody,
  type Decision,
  LASTING,
  openAsks,
} from "./asks.ts";
import { kitDefaults } from "./defaults.ts";
import { keySegment } from "./keys.ts";
import { FormError } from "./mcp-form.ts";
import { postAs } from "./post.ts";
import { createReceipts } from "./receipts.ts";
import { isCount, isObject, isString, listOf } from "./shape.ts";
import { checkKv, memoryKv, prefixKv } from "./stores.ts";
import type {
  ApplyHeld,
  ApprovalRequest,
  Approve,
  HeldCall,
  KeyValue,
  QuestionAnswer,
  QuestionForm,
  RuntimeQuestion,
} from "./types.ts";

type ToolRequest = Extract<ApprovalRequest, { kind: "tool" }>;
type RuntimeRequest = Extract<ApprovalRequest, { kind: "runtime" }>;
type QuestionRequest = Extract<ApprovalRequest, { kind: "question" }>;
type Answered = Extract<Decision, { state: "answered" }>;

/** What an ask's options are called. What each does is its id's, whatever it is called. */
export interface ApprovalOptionText {
  once: string;
  always: string;
  deny: string;
  stop: string;
}

/** What asks say; every text can be replaced. */
export interface ApprovalText {
  /**
   * The words of one ask, by its tool, its input or who asks: its question
   * and what its options are called. What is left out (or all of it, with
   * undefined) is as in `tool`, `runtime` and `options`. Only words: which
   * options there are and what each does stay as they are. Names that could
   * be taken for another option (the same as its name or id, any case) are
   * not used: that ask has the names of `options`. `input`: a tool's, with
   * what is secret masked, as for `tool`.
   */
  ask?(
    r: ToolRequest | RuntimeRequest,
    input?: string,
  ): { title?: string; options?: Partial<ApprovalOptionText> } | undefined;
  tool(r: ToolRequest, input: string): string;
  runtime(r: RuntimeRequest): string;
  question(r: Extract<ApprovalRequest, { kind: "question" }>): string;
  /** One field of a form an MCP server asks for (none: it only wants a yes). `first`: nothing was asked of it yet. `wrong`: why the last answer did not fit. */
  form(
    r: Extract<ApprovalRequest, { kind: "question" }>,
    form: QuestionForm,
    at: { first: boolean; question?: string; wrong?: string | undefined },
  ): string;
  /** What a form's asks offer beside a field's own options. */
  formOptions: { accept: string; skip: string; decline: string };
  /** What the model reads for a held call while a person is asked. */
  held(reason: string): string;
  /** The same for a call that is run on the answer. */
  heldToApply(reason: string): string;
  /** What the model reads when it makes such a call again after it was allowed, before it was told the outcome. */
  applying(tool: string): string;
  /** Told to the requester in its own stream: the call was run on the answer. `outcome` is what a call returns to the model. */
  applied(tool: string, outcome: string): string;
  /** Told to the requester in its own stream: the call was not run within `applyMs`, or the "always" that allowed it was taken back first, and it will not be. */
  expired(tool: string): string;
  /** The ask's last line: it was allowed, and the run it was made in is not there any more (`ApplyHeld`'s `gone`), so it was not run. */
  gone(tool: string): string;
  /** Written in the requester's own stream: its work was stopped while the call was kept to be run on the answer. `began`: it was being run then. */
  withdrawn(tool: string, began: boolean): string;
  /** Told to the requester in its own stream when it was asked elsewhere: its held call was answered. */
  answered(tool: string, decision: "allow" | "deny"): string;
  /** The ask's last line once answered. */
  outcome(label: string, by: string): string;
  closed: string;
  /** After what is told in the requester's own stream, where the call was about another (`ApprovalRouting.home`): which. */
  about(stream: string): string;
  /** In the requester's stream while it is asked elsewhere. */
  waiting(title: string): string;
  /** In the requester's stream: a runtime request or question asked elsewhere was answered. */
  replied(label: string): string;
  /** In the requester's stream: what it asked for was refused and its work there stopped. */
  stopped(title: string): string;
  options: ApprovalOptionText;
  /**
   * `options.always` where a lasting grant is limited (`request.onlyFor`), by
   * the name of what it is limited to, else its id. Default: with `options`
   * of the host's own, its `always` and that name.
   */
  alwaysFor(name: string): string;
}

/** The ids of what a form's asks offer beside a field's own options (which are numbered). */
const FORM = {
  accept: "form-accept",
  skip: "form-skip",
  decline: "form-decline",
} as const;

/** Whether one option's name is another's name or id, as an answer is read (`readChoice`). */
const ambiguous = (options: readonly AskOption[]) =>
  options.some((o) =>
    options.some(
      (other) =>
        other !== o &&
        [other.id, other.label.trim()].some(
          (x) => x.toLowerCase() === o.label.trim().toLowerCase(),
        ),
    ),
  );

const where = (r: ApprovalRequest) =>
  r.context ? `${r.context} · ${r.agent}` : r.agent;

export const defaultApprovalText: ApprovalText = {
  tool: (r, input) =>
    `${where(r)} asks to call ${r.tool.name}${input ? ` ${input}` : ""}: ${r.reason}`,
  runtime: (r) =>
    `${where(r)} asks to ${r.ask.text ?? (r.ask.tool ? `use ${r.ask.tool}` : r.type)}`,
  question: (r) =>
    `${where(r)} asks: ${r.questions.map((q) => q.question).join(" / ")}`,
  form: (r, { server, message }, { first, question, wrong }) =>
    [
      ...(first ? [`${where(r)} · ${server} asks: ${message}`] : []),
      ...(question ? [question] : []),
      ...(wrong ? [`(${wrong})`] : []),
    ].join("\n"),
  formOptions: {
    accept: "Accept",
    skip: "Leave empty",
    decline: "Decline to answer",
  },
  held: (reason) =>
    `${reason}. A person was asked. Do not call it again or work around it until they answer; you are told when they do, then call it again.`,
  heldToApply: (reason) =>
    `${reason}. A person was asked. If they allow it in time, this call is run as you made it and you are told its outcome. Do not call it again or work around it, before or after they answer.`,
  applying: (tool) =>
    `This call to ${tool} was allowed and is being run. Do not call it again: you are told its outcome.`,
  applied: (tool, outcome) =>
    `The held call to ${tool} was allowed and has been run. Its outcome: ${outcome}`,
  expired: (tool) =>
    `The held call to ${tool} expired: it was not run, and an answer to it no longer counts. Call it again if it is still wanted.`,
  gone: (tool) =>
    `The call to ${tool} was not run: the conversation it was made in is not there any more.`,
  withdrawn: (tool, began) =>
    began
      ? `The held call to ${tool} was allowed, and was being run when the work it was for was stopped: it may have taken effect.`
      : `The held call to ${tool} was not run, and will not be: the work it was for was stopped.`,
  answered: (tool, d) =>
    d === "allow"
      ? `The held call to ${tool} was allowed: call it again.`
      : `The held call to ${tool} was refused.`,
  outcome: (label, by) => `${label} · ${by}`,
  closed: "No longer waiting for an answer.",
  about: (stream) => `(It was about inbox:stream/${stream}.)`,
  waiting: (t) => `Waiting for a person's answer: ${t}`,
  replied: (l) => `Answered: ${l}`,
  stopped: (t) => `Refused, and stopped: ${t}`,
  options: {
    once: "Allow",
    always: "Always allow",
    deny: "Deny",
    stop: "Deny and stop",
  },
  alwaysFor: (name) => `Always allow for ${name}`,
};

export interface InboxApproveOptions {
  inbox: Inbox;
  /** Member ids who may answer; undefined: the stream's people. */
  who?: (
    request: ApprovalRequest,
    stream: StreamState,
  ) => readonly string[] | undefined;
  /** Lasting grants and when one was taken back, held calls' asks, and the calls to run on their answer (input as given, until it is settled); default in memory. Pass a durable one (the kit's `kv`) to keep them across restarts. */
  store?: KeyValue;
  /** How long an answer to a held call stays good for its retry. Default: kitDefaults.approvals.onceMs. */
  onceMs?: number;
  /** How long after it was held a call may still be run on its answer; then it expires. Default: kitDefaults.approvals.applyMs. */
  applyMs?: number;
  /** Wait this long for an answer before a held call fails `held` (someone may be right there). Default: kitDefaults.approvals.waitMs. */
  waitMs?: number;
  /** Who writes asks. Default: kitDefaults.approvals.member. */
  member?: Member;
  text?: Partial<ApprovalText>;
  now?: () => number;
  id?: () => string;
}

/** What a person allowed for good ("always"), as it is on record. */
export interface LastingGrant {
  /** Whom it is given to: the request's `principal`, else the agent. */
  principal: string;
  /** `tool:<name>`, `tool:<name>@<onlyFor>` where it is limited, or `runtime:<tool, else kind of request>` for a runtime's own requests. */
  what: string;
  /** What it is limited to (a mount point's id, say). Absent: the tool, whatever a call is for. */
  onlyFor?: string;
  /** Who gave it. This and what follows are absent for one stored before they were kept. */
  by?: string;
  /** When it was answered (epoch milliseconds). */
  at?: number;
  /** The ask it answered. */
  ask?: { id: string; stream: string; seq: number };
}

export interface InboxApprover {
  approve: Approve;
  /** The lasting grants that stand, of one principal or of all. */
  grants(principal?: string): Promise<LastingGrant[]>;
  /**
   * Take a lasting grant back (`by`: who does): what it allowed is asked
   * about again from the next call on. Calls it let through already go on.
   * An "always" answered before this no longer counts, for a held call not
   * yet run either. False: there was none.
   */
  revoke(
    principal: string,
    what: string,
    options: { by: string },
  ): Promise<boolean>;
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
  /** Asked elsewhere: the note's seq in the requester's own stream. */
  home?: number;
}

/** What a lasting grant is for. */
type Granted = Pick<LastingGrant, "principal" | "what" | "onlyFor">;

type ToApply = NonNullable<HeldAsk["apply"]>;

/** Which ask stands for a held call. */
interface HeldAsk {
  stream: string;
  seq: number;
  /** For one run on the answer. */
  apply?: {
    ask: string;
    call: HeldCall;
    /** When it was held (epoch milliseconds). */
    at: number;
    /** The lasting grant "always" gives; absent for `everyTime`. (A string: kept by an earlier version, which grants nothing now.) */
    grant?: Granted | string;
    /** Asked elsewhere: where its own stream was then. A stop mark after it ends the call. */
    home?: number;
  };
}

/**
 * `answer` in place of `approve`, which it asks for what it does not answer
 * itself. All that `approve` says of itself beside being called (`applies`,
 * `knowsOnlyFor`, what is added later) holds for it too; a plain closure, or
 * a copy of one of them by name, loses the rest.
 */
export function wrapApprove(
  approve: Approve,
  answer: (r: ApprovalRequest) => Promise<AskAnswer>,
): Approve {
  return Object.assign((r: ApprovalRequest) => answer(r), approve);
}

/**
 * An approve that changes each request before `approve` sees it (where it is
 * asked, for whom). As `wrapApprove`, it is otherwise what `approve` is.
 */
export function routeApprove(
  approve: Approve,
  route: (r: ApprovalRequest) => ApprovalRequest,
): Approve {
  return wrapApprove(approve, (r) => approve(route(r)));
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

/** A decision on one input must not count for another: no input can be made to have this one's. */
const digest = (s: string) =>
  createHash("sha256").update(s).digest("base64url");

/** What an earlier version told inputs apart by. */
function hashBefore(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

/** Whether a key an earlier version made of these names, joined by `|` as they are, is nobody else's: not with a `|` in one, nor what looks like an escaped one. */
const single = (...names: string[]) => names.every((n) => !/[%|]/.test(n));

const isGranted = (v: unknown): v is Granted =>
  isObject(v) &&
  isString(v.principal) &&
  isString(v.what) &&
  (v.onlyFor === undefined || isString(v.onlyFor));

const isApply = (v: unknown): v is ToApply =>
  isObject(v) &&
  isString(v.ask) &&
  isCount(v.at) &&
  isObject(v.call) &&
  isString(v.call.id) &&
  isString(v.call.tool) &&
  isObject(v.call.turn) &&
  (v.grant === undefined || isString(v.grant) || isGranted(v.grant)) &&
  (v.home === undefined || isCount(v.home));

/** A stored row, when it is one; one whose call cannot be read is none. */
const asHeld = (v: unknown): HeldAsk | null =>
  isObject(v) &&
  isString(v.stream) &&
  isCount(v.seq) &&
  (v.apply === undefined || isApply(v.apply))
    ? (v as unknown as HeldAsk)
    : null;

export function inboxApprove(options: InboxApproveOptions): InboxApprover {
  const { inbox } = options;
  const text: ApprovalText = { ...defaultApprovalText, ...options.text };
  /** `alwaysFor` where the host has none that can be used: in its own words, if it has those. */
  const alwaysFor = options.text?.options
    ? (name: string) => `${text.options.always} · ${name}`
    : defaultApprovalText.alwaysFor;
  const member: Member = options.member ?? {
    ...kitDefaults.approvals.member,
  };
  const now = options.now ?? Date.now;
  const onceMs = options.onceMs ?? kitDefaults.approvals.onceMs;
  const applyMs = options.applyMs ?? kitDefaults.approvals.applyMs;
  const waitMs = options.waitMs ?? kitDefaults.approvals.waitMs;
  const store: KeyValue = checkKv(options.store ?? memoryKv());
  let n = 0;
  const newId =
    options.id ?? (() => `ask-${Date.now().toString(36)}${(++n).toString(36)}`);
  /** Who acts on a decision as it arrives: runtime requests, and held calls inside `waitMs`. */
  const live = new Map<
    string,
    (d: Answered, stream: string, seq: number) => Promise<void>
  >();
  /** Who stops the requester of a held call, while this process remembers it. */
  const stoppers = new Map<string, (by: string) => Promise<void>>();

  // Each name is a segment, so a key says one thing: what is granted to one
  // principal for one tool is nobody else's and nothing else's.
  const keyOf = (...names: string[]) => names.map(keySegment).join("|");
  /** What a call is of. One that is held for something alone is another call than the same for something else. */
  const callOf = (r: ToolRequest) => {
    const call = r.onlyFor
      ? stable([r.onlyFor.id, null, inputOf(r)])
      : inputOf(r);
    // The same by two runs of one agent is two.
    return r.turn.run === undefined
      ? call
      : stable([{ run: r.turn.run }, call]);
  };
  /** Its input: for a mount point, by its id and not by the name the input has. */
  const inputOf = (r: ToolRequest) => {
    const { mount } = r.turn;
    const { input } = r.call;
    if (mount === undefined) return stable(input);
    // A call made in one for a mount point is for it too, and names none.
    if (r.mountParam === undefined || !isObject(input))
      return stable([mount, input]);
    const { [r.mountParam]: _, ...rest } = input;
    return stable([mount, rest]);
  };
  /** `held|<principal>|<tool>|<input>`; one run on the answer is that agent's alone: `apply|<agent>|<principal>|<tool>|<input>`. */
  const heldKey = (r: ToolRequest) => {
    const of = [r.principal ?? r.agent, r.tool.name, digest(callOf(r))];
    return r.apply ? keyOf("apply", r.agent, ...of) : keyOf("held", ...of);
  };
  /** The same as an earlier version wrote it, names as they are; null: it may be another's as well. */
  const heldKeyBefore = (r: ToolRequest) => {
    const names = [r.principal ?? r.agent, r.tool.name, r.agent];
    // It had none for a mount point, nor one that is limited.
    return r.turn.mount === undefined &&
      r.turn.run === undefined &&
      !r.onlyFor &&
      single(...names)
      ? `held|${names[0]}|${names[1]}|${hashBefore(stable(r.call.input))}${r.apply ? `|${r.agent}` : ""}`
      : null;
  };

  /** How each agent running here runs its allowed calls. */
  const appliers = new Map<string, ApplyHeld>();
  /** Asks whose call is being run, or may still go through by itself (`waitMs`). */
  const busy = new Set<string>();
  /** Calls a person's answer (not a grant) let through: it covers their further holds. */
  const covered = new WeakSet<object>();
  const chains = new Map<string | symbol, Promise<unknown>>();
  /** One change at a time to what is kept for an agent, or (`GRANTS`) to the grants. */
  const inOrder = <T>(
    agent: string | symbol,
    f: () => Promise<T>,
  ): Promise<T> => {
    const next = (chains.get(agent) ?? Promise.resolve()).then(f);
    const settled = next
      .catch(() => undefined)
      .then(() => {
        if (chains.get(agent) === settled) chains.delete(agent);
      });
    chains.set(agent, settled);
    return next;
  };
  // Apart from every agent's order: a grant is made inside one.
  const GRANTS = Symbol("grants");
  const grantKey = (g: Granted) => keyOf("always", g.principal, g.what);
  const revokedKey = (g: Granted) => keyOf("revoked", g.principal, g.what);
  /** The same as an earlier version wrote them, names as they are. */
  const grantKeyBefore = (g: Granted) => `always|${g.principal}|${g.what}`;
  const revokedKeyBefore = (g: Granted) => `revoked|${g.principal}|${g.what}`;
  const toolGrant = (r: ToolRequest): Granted => ({
    principal: r.principal ?? r.agent,
    // No tool's name has an `@`, so this is no other tool's.
    what: `tool:${r.tool.name}${r.onlyFor ? `@${r.onlyFor.id}` : ""}`,
    ...(r.onlyFor ? { onlyFor: r.onlyFor.id } : {}),
  });
  /**
   * The grant that stands, and under which key. It says itself whose it is;
   * `true`, from before it did, counts only where the old key says one thing.
   */
  async function standing(
    g: Granted,
  ): Promise<{ key: string; grant: LastingGrant | true } | null> {
    const at = grantKey(g);
    const before = grantKeyBefore(g);
    for (const key of at === before ? [at] : [at, before]) {
      const v = await store.get(key);
      if (v === true && key === before && single(g.principal, g.what))
        return { key, grant: true };
      if (isGranted(v) && v.principal === g.principal && v.what === g.what)
        return { key, grant: v };
    }
    return null;
  }
  const granted = async (g: Granted) => (await standing(g)) !== null;
  /** Whether what this "always" granted was taken back since it was answered. */
  async function takenBack(g: Granted, d: Answered): Promise<boolean> {
    if (d.choice !== LASTING) return false;
    for (const key of new Set([revokedKey(g), revokedKeyBefore(g)])) {
      const r = await store.get(key);
      if (isObject(r) && isCount(r.at) && Date.parse(d.at) <= r.at) return true;
    }
    return false;
  }
  /**
   * The lasting grant an "always" gives, when a person gave it. From anyone
   * else a host lets answer (`who`), it allows this once: what widens needs
   * a person, whichever way the answer came. One that stands stays as it was
   * given; one taken back since the answer is not given again by it.
   */
  async function grantLasting(
    g: Granted,
    d: Answered,
    ask: NonNullable<LastingGrant["ask"]>,
  ) {
    if (d.choice !== LASTING) return;
    const [e] = await inbox.history(ask.stream, {
      after: d.seq - 1,
      limit: 1,
    });
    if (e?.seq !== d.seq || e.author.kind !== "person") return;
    await inOrder(GRANTS, async () => {
      const had = await standing(g);
      if ((had && had.grant !== true) || (await takenBack(g, d))) return;
      const grant: LastingGrant = {
        principal: g.principal,
        what: g.what,
        ...(g.onlyFor === undefined ? {} : { onlyFor: g.onlyFor }),
        by: d.by,
        at: Date.parse(d.at),
        ask: { id: ask.id, stream: ask.stream, seq: ask.seq },
      };
      const key = grantKey(g);
      await store.update(key, (v) => (isGranted(v) ? v : grant));
      // By another process, since it was looked at above.
      if (await takenBack(g, d))
        await store.update(key, (v) =>
          stable(v ?? null) === stable(grant) ? undefined : v,
        );
    });
  }
  async function grants(principal?: string): Promise<LastingGrant[]> {
    const out = new Map<string, LastingGrant>();
    for (const { key, value } of await store.list("always|")) {
      const [, who, what, more] = key.split("|");
      const g: LastingGrant | null = isGranted(value)
        ? { ...value }
        : value === true &&
            who &&
            what &&
            more === undefined &&
            single(who, what)
          ? { principal: who, what }
          : null;
      // What does not stand where it is found is not listed either.
      if (!g || (principal !== undefined && g.principal !== principal))
        continue;
      const at = grantKey(g);
      if (key === at || key === grantKeyBefore(g)) out.set(at, g);
    }
    return [...out.values()].sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  }
  const revoke: InboxApprover["revoke"] = (principal, what, { by }) =>
    inOrder(GRANTS, async () => {
      const g = { principal, what };
      const had = await standing(g);
      if (!had) return false;
      // Not before the answer that gave it, whatever the clocks say. Written first: cut short, the grant stands and can be taken back again.
      const given = had.grant === true ? 0 : (had.grant.at ?? 0);
      await store.put(revokedKey(g), { by, at: Math.max(now(), given) });
      await store.put(had.key, undefined);
      const other = await standing(g);
      if (other) await store.put(other.key, undefined);
      return true;
    });
  /** What "always" on a held call's ask grants, until it is answered. Not in the ask: an entry can be edited. The number is last, so the key says one thing whatever the stream's name. */
  const offerKey = (stream: string, seq: number) => `offer|${stream}|${seq}`;

  /** What stands for a held call, and under which key; null: nothing does. */
  async function heldOf(r: ToolRequest) {
    const key = heldKey(r);
    const now = asHeld(await store.get(key));
    if (now) return { key, held: now };
    const old = heldKeyBefore(r);
    const before = old === null ? null : asHeld(await store.get(old));
    if (!old || !before) return null;
    // That key says little of the input; the call that was kept says all.
    return !before.apply ||
      stable(before.apply.call.input) === stable(r.call.input)
      ? { key: old, held: before }
      : null;
  }

  /** The list an earlier version kept of an agent's calls to run; their rows were at `held|…`. */
  const listBefore = (agent: string) => `apply|${agent}`;
  const keysBefore = async (agent: string) =>
    listOf(await store.get(listBefore(agent)), isString);
  /** The calls an agent has to run on their answer. */
  async function toApply(agent: string) {
    const out: { key: string; held: HeldAsk & { apply: ToApply } }[] = [];
    const take = (key: string, v: unknown) => {
      const held = asHeld(v);
      if (held?.apply) out.push({ key, held: { ...held, apply: held.apply } });
    };
    for (const key of await keysBefore(agent)) take(key, await store.get(key));
    for (const { key, value } of await store.list(`${keyOf("apply", agent)}|`))
      take(key, value);
    return out;
  }
  /** Nothing is kept of it any more. */
  async function drop(agent: string, key: string) {
    await store.put(key, undefined);
    if (key.startsWith("held|")) await unlist(agent, key);
  }
  const unlist = (agent: string, key: string) =>
    store.update(listBefore(agent), (v) => {
      const left = listOf(v, isString).filter((k) => k !== key);
      return left.length ? left : undefined;
    });

  /** When `tidy` last went through the rows. */
  let tidied = 0;
  /**
   * Drop the rows no call will come back to: the ask was closed or is gone,
   * its answer is older than `onceMs`, or it is a `null` an earlier version
   * left. A call that does come is asked again, as it would be with the row.
   * So do offers whose ask is over.
   */
  async function tidy() {
    tidied = now();
    const rows = [
      ...(await store.list("held|")),
      ...(await store.list("apply|")),
    ];
    for (const { key, value } of rows) {
      const held = asHeld(value);
      // Calls to be run end in `sweep`.
      if (held?.apply || (!held && value !== null)) continue;
      const d = held && (await askAt(inbox, held.stream, held.seq))?.decision;
      if (
        d?.state === "open" ||
        (d?.state === "answered" && now() - Date.parse(d.at) <= onceMs)
      )
        continue;
      // Asked again meanwhile, it stands for that.
      await store.update(key, (v) =>
        stable(v ?? null) === stable(value) ? undefined : v,
      );
    }
    for (const { key, value } of await store.list("offer|")) {
      const [, stream, seq] = /^offer\|(.*)\|(\d+)$/s.exec(key) ?? [];
      if (stream === undefined) continue;
      const s = await askAt(inbox, stream, Number(seq));
      // Answered and not yet done, the answer is still being acted on.
      if (value === null || !s || s.ask.done || s.decision.state === "closed")
        await store.put(key, undefined);
    }
    for (const { key, value } of await store.list("always|"))
      if (value === null)
        await store.update(key, (v) => (v === null ? undefined : v));
    // The list an earlier version kept of the grants: they are found by their keys.
    await store.put("grants|", undefined);
  }

  const choices = (
    names: ApprovalOptionText,
    lasting: boolean,
    stoppable: boolean,
  ): AskOption[] => [
    { id: "allow", label: names.once },
    ...(lasting ? [{ id: LASTING, label: names.always, lasting: true }] : []),
    { id: "deny", label: names.deny },
    ...(stoppable ? [{ id: "stop", label: names.stop }] : []),
  ];
  /** An ask's title and options, in words of its own where the host has some for it. */
  const worded = (
    r: ToolRequest | RuntimeRequest,
    lasting: boolean,
    input?: string,
  ): Pick<AskData, "title" | "options"> => {
    const own = text.ask?.(r, input);
    const general = { ...text.options };
    const limit = r.kind === "tool" ? r.onlyFor : undefined;
    if (limit) {
      general.always = (options.text?.alwaysFor ?? alwaysFor)(
        limit.name ?? limit.id,
      ).trim();
      if (!general.always || ambiguous(choices(general, true, true)))
        general.always = alwaysFor(limit.id);
    }
    const names = { ...general };
    for (const k of ["once", "always", "deny", "stop"] as const) {
      const name = own?.options?.[k]?.trim();
      if (name) names[k] = name;
    }
    return {
      title:
        own?.title?.trim() ||
        (r.kind === "tool" ? text.tool(r, input ?? "") : text.runtime(r)),
      // An answer is read by name or id: one that says two things could allow
      // what was refused. Also of an option this ask does not have.
      options: choices(
        ambiguous(choices(names, true, true)) ? general : names,
        lasting,
        stoppable(r),
      ),
    };
  };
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
      try {
        await postAs(
          inbox,
          ask.home.stream,
          member,
          {
            text: text.stopped(ask.title),
            data: { ...ask.home.stopped, by: d.by },
          },
          ask.home.stopKey,
          { kind: "event" },
        );
      } catch (e) {
        if (!(e instanceof InboxError && e.code === "conflict")) throw e;
        // The work it was asked for ended first: a refusal like any other.
        if (ask.kind === "tool")
          await tellHome(ask, text.answered(ask.tool ?? "", "deny"), true);
        else await tellHome(ask, text.replied(labelOf(ask, d)), false);
      }
    else {
      if (ask.home) await tellHome(ask, text.stopped(ask.title), false);
      await stop?.(d.by);
    }
  }
  const labelOf = (ask: AskData, d: Answered) =>
    ask.options.find((o) => o.id === d.choice)?.label ??
    maskTokens(d.text ?? "");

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
    const home = r.home ?? r.turn?.stream;
    const about = r.turn?.stream;
    const away = home !== undefined && home !== stream ? home : undefined;
    const stopKey = away && (await r.waitMarks?.stopKey?.());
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
              ...(stopKey ? { stopKey } : {}),
              ...(about !== undefined && about !== away ? { about } : {}),
            },
          }
        : {}),
    };
    const e = await postAs(inbox, stream, member, askBody(data), undefined, {
      kind: "event",
      // The reply to it is for the requester (it wakes it where it is a member).
      mentions: [r.as ?? r.agent],
    });
    if (!e) return null;
    const note =
      away &&
      (await postAs(
        inbox,
        away,
        member,
        {
          text: atHome(data, text.waiting(data.title)),
          ...(r.waitMarks ? { data: r.waitMarks.waiting(id) } : {}),
        },
        undefined,
        { kind: "event" },
      ));
    return {
      ask: data,
      stream,
      seq: e.seq,
      ...(note ? { home: note.seq } : {}),
    };
  }

  /** Show how the ask ended, on the ask itself (bridges edit it, buttons go). */
  const mark = (
    p: Posted,
    done: "answered" | "closed",
    status: string,
    key?: string,
  ) =>
    postAs(inbox, p.stream, member, askBody({ ...p.ask, done }, status), key, {
      kind: "edit",
      target: p.seq,
    });

  /** What is told in a stream the call was not about says which it was: the turn it wakes is about this one. */
  const atHome = (ask: AskData, said: string) =>
    ask.home?.about === undefined
      ? said
      : `${said}\n${text.about(ask.home.about)}`;

  /** Tell the requester in its own stream, when it was asked elsewhere. */
  const tellHome = (ask: AskData, said: string, wake: boolean) =>
    ask.home
      ? postAs(
          inbox,
          ask.home.stream,
          member,
          {
            text: atHome(ask, said),
            ...(ask.home.resumed ? { data: ask.home.resumed } : {}),
          },
          undefined,
          wake ? { mentions: [ask.for] } : { kind: "event" },
        )
      : Promise.resolve(null);

  /** `key`: the row of its ask, which is spent with this. */
  async function settleTool(
    r: ToolRequest,
    d: Answered,
    ask: NonNullable<LastingGrant["ask"]>,
    key: string,
  ): Promise<"allow" | "deny"> {
    await inOrder(r.agent, () => drop(r.agent, key));
    if (refused(d)) return "deny";
    covered.add(r.call);
    if (!r.everyTime) await grantLasting(toolGrant(r), d, ask);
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

  const receiptsOf = (id: string) => prefixKv(store, `applied|${id}|`);
  const overdue = (a: ToApply) => now() >= a.at + applyMs;
  /** When the next of an agent's held calls expires. */
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let closed = false;
  function wakeAt(agent: string, at: number | undefined) {
    clearTimeout(timers.get(agent));
    timers.delete(agent);
    if (at === undefined || closed) return;
    const timer = setTimeout(
      () => sweepSoon(agent),
      Math.min(Math.max(1, at - now()), 2 ** 31 - 1),
    );
    (timer as { unref?: () => void }).unref?.();
    timers.set(agent, timer);
  }

  /** Whether the requester's work was stopped since the call was held, by its own stream: whoever stopped it, and also when it was taken up again since. */
  async function stoppedSince(ask: AskData, since: number | undefined) {
    const { stream, stopped } = ask.home ?? {};
    if (!stream || !stopped || since === undefined) return false;
    const is = (data: Record<string, unknown> | undefined) =>
      Object.entries(stopped).every(
        ([k, v]) => stable(data?.[k]) === stable(v),
      );
    for (let after = since; ; ) {
      const page = await inbox.history(stream, { after, limit: 200 });
      if (page.some((e) => is(e.data))) return true;
      const last = page.at(-1);
      if (!last || page.length < 200) return false;
      after = last.seq;
    }
  }

  /** It ends with the work it was for. The ask of one that was answered and began stays as it was answered. */
  async function withdraw(
    ask: AskData,
    stream: string,
    seq: number,
    call: HeldCall,
    began: boolean,
  ) {
    stoppers.delete(ask.id);
    await store.put(offerKey(stream, seq), undefined);
    if (!began)
      await mark(
        { ask, stream, seq },
        "closed",
        text.closed,
        `closed:${ask.id}`,
      );
    await tellCall(ask, stream, text.withdrawn(call.tool, began), {
      withdrawn: ask.id,
      tool: call.tool,
      ...(began ? { began: true } : {}),
    });
  }

  /** Nobody is there any more for what was asked with this as its own stream (`Approve.withdraw`). */
  async function withdrawAll(home: string) {
    const rows = [
      ...(await store.list("apply|")),
      ...(await store.list("held|")),
    ];
    for (const { key, value } of rows) {
      const held = asHeld(value);
      const s = held && (await askAt(inbox, held.stream, held.seq));
      if (!held || s?.ask.home?.stream !== home) continue;
      const { ask } = s;
      await inOrder(ask.for, () => drop(ask.for, key));
      if (!held.apply) continue;
      const receipts = createReceipts(receiptsOf(ask.id));
      // Allowed and not begun: the ask does not say that it was done.
      if (s.decision.state === "answered" && !refused(s.decision))
        if (!(await receipts.read()))
          await mark(
            { ask, stream: held.stream, seq: held.seq },
            "closed",
            text.gone(held.apply.call.tool),
          );
      await receipts.clear();
    }
    for (const s of await openAsks(inbox, { member: member.id })) {
      if (s.by !== member.id || s.ask.home?.stream !== home) continue;
      live.delete(s.ask.id);
      stoppers.delete(s.ask.id);
      await store.put(offerKey(s.stream, s.seq), undefined);
      await mark(s, "closed", text.closed, `closed:${s.ask.id}`);
    }
  }

  /** Too late to run it, or its "always" was taken back. Each step is keyed, so one cut short is done again. */
  async function expire(
    ask: AskData,
    stream: string,
    seq: number,
    call: HeldCall,
  ) {
    stoppers.delete(ask.id);
    await store.put(offerKey(stream, seq), undefined);
    await mark({ ask, stream, seq }, "closed", text.closed, `closed:${ask.id}`);
    await tellCall(ask, stream, text.expired(call.tool), {
      expired: ask.id,
      tool: call.tool,
    });
  }

  /** The end of a held call, in its agent's stream: said once, whatever it was. */
  async function tellCall(
    ask: AskData,
    stream: string,
    said: string,
    data: Record<string, unknown>,
  ) {
    try {
      await postAs(
        inbox,
        ask.home?.stream ?? stream,
        member,
        {
          text: atHome(ask, said),
          data: { ...ask.home?.resumed, ...data },
        },
        `applied:${ask.id}`,
        { mentions: [ask.for] },
      );
    } catch (e) {
      // Told before a crash, in other words: told.
      if (!(e instanceof InboxError && e.code === "conflict")) throw e;
    }
  }

  /**
   * Go through what an agent has kept: run what was allowed (when the agent
   * is here), end what expired, drop what was refused or closed. Asked again
   * at will.
   */
  const sweep = (agent: string): Promise<void> =>
    inOrder(agent, async () => {
      if (closed) return;
      const run = appliers.get(agent);
      let next: number | undefined;
      for (const { key, held: h } of await toApply(agent)) {
        const { ask: id } = h.apply;
        const grant =
          typeof h.apply.grant === "object" ? h.apply.grant : undefined;
        if (busy.has(id)) continue;
        const s = await askAt(inbox, h.stream, h.seq);
        const d = s?.decision;
        if (d?.state === "answered" && refused(d)) {
          // Read when it is called again, as any refusal; its input is not needed.
          await store.update(key, (v) =>
            v === undefined ? v : { stream: h.stream, seq: h.seq },
          );
          if (key.startsWith("held|")) await unlist(agent, key);
          continue;
        }
        // One that began is not too late: its receipt says what became of it.
        const began = (await createReceipts(receiptsOf(id)).read()) !== null;
        if (s && (await stoppedSince(s.ask, h.apply.home))) {
          await withdraw(s.ask, h.stream, h.seq, h.apply.call, began);
          await drop(agent, key);
          if (began) await createReceipts(receiptsOf(id)).clear();
          continue;
        }
        const over =
          overdue(h.apply) ||
          (grant && d?.state === "answered" && (await takenBack(grant, d)));
        if (s && over && !began) {
          await expire(s.ask, h.stream, h.seq, h.apply.call);
          await drop(agent, key);
          continue;
        }
        if (!s || d?.state === "closed") {
          await drop(agent, key);
          continue;
        }
        if (!began) next = Math.min(next ?? Infinity, h.apply.at + applyMs);
        if (d?.state !== "answered" || !run) continue;
        if (grant)
          await grantLasting(grant, d, { id, stream: h.stream, seq: h.seq });
        busy.add(id);
        void applyNow(run, agent, key, h.apply, s.ask, h);
      }
      wakeAt(agent, next);
    });
  const sweepSoon = (agent: string) => void sweep(agent).catch(() => undefined);

  async function applyNow(
    run: ApplyHeld,
    agent: string,
    key: string,
    { ask: id, call }: ToApply,
    ask: AskData,
    { stream, seq }: Pick<HeldAsk, "stream" | "seq">,
  ) {
    try {
      await run(call, {
        ask: id,
        store: receiptsOf(id),
        async tell({ result, text: outcome }) {
          await tellCall(ask, stream, text.applied(call.tool, outcome), {
            applied: id,
            tool: call.tool,
            ok: result.ok,
            ...(result.ok ? {} : { error: result.error.code }),
          });
          await inOrder(agent, () => drop(agent, key));
        },
        async gone() {
          // The ask shows the answer first.
          await replying;
          await store.put(offerKey(stream, seq), undefined);
          await mark({ ask, stream, seq }, "closed", text.gone(call.tool));
          await inOrder(agent, () => drop(agent, key));
        },
      });
    } catch {
      // Not told: it stays, and its receipt says how far it came.
    } finally {
      busy.delete(id);
      // Its run was cut off: the agent was started again meanwhile, or its work was stopped.
      if (appliers.get(agent) !== run) sweepSoon(agent);
    }
  }

  /** Whether an allowed ask's call is still to be run or was: else (its record was lost) the agent has to call again. */
  async function accounted(ask: AskData, stream: string): Promise<boolean> {
    if (busy.has(ask.id)) return true;
    const kept = await inOrder(ask.for, async () =>
      (await toApply(ask.for)).some((x) => x.held.apply.ask === ask.id),
    );
    if (kept) return true;
    const st = await inbox.stream(ask.home?.stream ?? stream);
    if (!st) return true;
    const recent = await inbox.history(st.id, {
      before: st.seq + 1,
      limit: kitDefaults.asks.limit,
    });
    return recent.some(
      (e) =>
        e.data?.applied === ask.id ||
        e.data?.expired === ask.id ||
        e.data?.withdrawn === ask.id,
    );
  }

  /** An allowing reply came: run its call, or have the agent call again when nothing is known of it. */
  async function runAllowed(ask: AskData, stream: string) {
    await sweep(ask.for);
    // Expired is told too, so it is accounted for.
    if (await accounted(ask, stream)) return;
    await postAs(
      inbox,
      ask.home?.stream ?? stream,
      member,
      {
        text: atHome(ask, text.answered(ask.tool ?? "", "allow")),
        ...(ask.home?.resumed ? { data: ask.home.resumed } : {}),
      },
      `answered:${ask.id}`,
      { mentions: [ask.for] },
    );
  }

  async function tool(r: ToolRequest): Promise<AskAnswer> {
    if (r.further && covered.has(r.call)) return "allow";
    const held = {
      pending: r.apply ? text.heldToApply(r.reason) : text.held(r.reason),
    };
    const grant = toolGrant(r);
    let was = await heldOf(r);
    if (was?.held.apply && overdue(was.held.apply)) {
      await sweep(r.agent);
      was = await heldOf(r);
    }
    const h = was?.held;
    const s = h && (await askAt(inbox, h.stream, h.seq));
    const d = s?.decision;
    const settle = (d: Answered, { key, held: h }: NonNullable<typeof was>) =>
      settleTool(
        r,
        d,
        { id: s?.ask.id ?? "", stream: h.stream, seq: h.seq },
        key,
      );
    const fresh = (d: Answered) => now() - Date.parse(d.at) <= onceMs;
    // An answer to this very call comes before a grant: it covers its further holds, and may be spent on a run.
    if (was && d?.state === "answered" && !refused(d)) {
      const back = await takenBack(grant, d);
      if (was.held.apply) {
        if (back) await sweep(r.agent);
        if (!back || (await heldOf(r))) {
          // The answer is spent on the run; this call would be a second one.
          sweepSoon(r.agent);
          return { pending: text.applying(r.tool.name) };
        }
      } else if (!back && fresh(d)) return settle(d, was);
    }
    if (!r.everyTime && (await granted(grant))) return "allow";
    if (was) {
      const { key } = was;
      if (d?.state === "open") return held;
      if (d?.state === "answered" && refused(d) && fresh(d))
        return settle(d, was);
      // Closed, gone, stale or taken back: ask again.
      await inOrder(r.agent, () => drop(r.agent, key));
    }
    const id = newId();
    // Until this call is over it may go through by itself.
    if (r.apply) busy.add(id);
    try {
      const input = summary(redact(r.tool.input, r.call.input), 200);
      const p = await post(
        r,
        {
          kind: "tool",
          tool: r.tool.name,
          ...worded(r, !r.everyTime, input),
          ...(r.apply ? { apply: true as const } : {}),
        },
        id,
      );
      if (!p) return "deny";
      await keep(r, p);
      if (waitMs > 0) {
        const d = await within(p.ask.id, waitMs, r.signal);
        if (d) {
          const decided = await settleTool(
            r,
            d,
            { id: p.ask.id, stream: p.stream, seq: p.seq },
            heldKey(r),
          );
          if (d.choice === "stop") await stopFor(p.ask, d, r.stop);
          return decided;
        }
      }
      if (r.stop) stoppers.set(p.ask.id, r.stop);
      return held;
    } finally {
      if (r.apply) {
        busy.delete(id);
        // It may have been answered meanwhile.
        sweepSoon(r.agent);
      }
    }
  }

  /** Which ask stands for this call; with the call itself when it is run on the answer. */
  async function keep(r: ToolRequest, p: Posted) {
    const key = heldKey(r);
    const at = { stream: p.stream, seq: p.seq };
    const { apply } = r;
    if (now() - tidied > onceMs) void tidy().catch(() => undefined);
    if (!r.everyTime) await store.put(offerKey(p.stream, p.seq), toolGrant(r));
    if (!apply) return store.put(key, at);
    const kept: HeldAsk = {
      ...at,
      apply: {
        ask: p.ask.id,
        call: apply,
        at: now(),
        ...(p.home === undefined ? {} : { home: p.home }),
        ...(r.everyTime ? {} : { grant: toolGrant(r) }),
      },
    };
    // Not amid a sweep, which may be done with what stood here before.
    await inOrder(r.agent, () => store.put(key, kept));
  }

  const closeOn = (signal: AbortSignal, p: Posted) => {
    const close = () => {
      if (!live.delete(p.ask.id)) return;
      void mark(p, "closed", text.closed)
        .then(() => tellHome(p.ask, text.closed, false))
        .catch(() => undefined);
    };
    // It may have been over while it was posted.
    if (signal.aborted) close();
    else signal.addEventListener("abort", close, { once: true });
  };

  async function runtime(r: Extract<ApprovalRequest, { kind: "runtime" }>) {
    const grant: Granted = {
      principal: r.principal ?? r.agent,
      what: `runtime:${r.ask.tool ?? r.type}`,
    };
    if (await granted(grant)) return "allow" as const;
    // Waited on from before it is posted, so the start-up sweep leaves it.
    const id = newId();
    live.set(id, async (d, stream, seq) => {
      await grantLasting(grant, d, { id, stream, seq });
      await r.answer(refused(d) ? "deny" : "allow");
      if (d.choice === "stop" && p) await stopFor(p.ask, d, r.stop);
    });
    const p = await post(
      r,
      {
        kind: "approval",
        ...worded(r, true),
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

  /**
   * A form, one ask for each field, in order; what does not fit is asked
   * again. One with a secret field is declined: a reply stays in the record.
   */
  async function form(r: QuestionRequest, of: QuestionForm) {
    if (r.questions.some((q) => q.secret)) return "deny" as const;
    const answers: Record<string, { selected?: string[]; text?: string }> = {};
    const labels = text.formOptions;
    const finish = async () => {
      try {
        await r.answer({ answers: { ...answers } });
      } catch (e) {
        if (!(e instanceof FormError)) throw e;
        const wrong = new Map(e.issues.map((i) => [i.field, i.message]));
        const again = r.questions.filter((q) => wrong.has(q.id));
        if (!again.length || !(await next(again, wrong)))
          await r.answer({ declined: true });
      }
    };
    /** Ask for the first of these; the rest once it is answered. False: there is nobody to ask. */
    const next = async (
      todo: readonly RuntimeQuestion[],
      wrong?: ReadonlyMap<string, string>,
    ): Promise<boolean> => {
      if (r.signal.aborted) return true;
      const [q, ...rest] = todo;
      const opts: AskOption[] = (q ? (q.options ?? []) : []).map((o, i) => ({
        id: String(i + 1),
        label: o.label,
      }));
      const id = newId();
      live.set(id, async (d) => {
        if (d.choice === FORM.decline) return r.answer({ declined: true });
        if (q && d.choice !== FORM.skip) {
          const label = opts.find((o) => o.id === d.choice)?.label;
          const said = d.text ?? "";
          answers[q.id] =
            label !== undefined
              ? { selected: [label] }
              : q.multiSelect
                ? {
                    selected: said.split(",").map((t) => {
                      const v = t.trim();
                      return opts.find((o) => o.id === v)?.label ?? v;
                    }),
                  }
                : { text: said };
        } else if (q) delete answers[q.id];
        if (rest.length === 0) return finish();
        if (!(await next(rest, wrong))) await r.answer({ declined: true });
      });
      const p = await post(
        r,
        {
          kind: "question",
          title: text.form(r, of, {
            first: !wrong && q === r.questions[0],
            ...(q ? { question: q.question } : {}),
            ...(q && wrong?.has(q.id) ? { wrong: wrong.get(q.id) } : {}),
          }),
          options: [
            ...opts,
            ...(q ? [] : [{ id: FORM.accept, label: labels.accept }]),
            ...(q?.optional ? [{ id: FORM.skip, label: labels.skip }] : []),
            { id: FORM.decline, label: labels.decline },
          ],
          ...(q && (opts.length === 0 || q.allowOther || q.multiSelect)
            ? { text: true }
            : {}),
        },
        id,
      );
      if (!p) {
        live.delete(id);
        return false;
      }
      closeOn(r.signal, p);
      return true;
    };
    return (await next(r.questions)) ? ("pending" as const) : ("deny" as const);
  }

  async function question(r: QuestionRequest) {
    if (r.form) return form(r, r.form);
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
    // Before the ask is marked: a failure here has the reply read again.
    if (s.ask.apply && !refused(d) && !live.has(s.ask.id)) {
      await runAllowed(s.ask, stream);
      // It came too late: the ask says so already.
      if ((await askAt(inbox, stream, replyTo))?.ask.done) return;
    }
    const offer = offerKey(stream, s.seq);
    const grant = await store.get(offer);
    if (isGranted(grant)) {
      await grantLasting(grant, d, { id: s.ask.id, stream, seq: s.seq });
      await store.put(offer, undefined);
    }
    const p: Posted = { ask: s.ask, stream, seq: s.seq };
    const label = labelOf(s.ask, d);
    await mark(p, "answered", text.outcome(label, d.by));
    const act = live.get(s.ask.id);
    live.delete(s.ask.id);
    const stop = stoppers.get(s.ask.id);
    stoppers.delete(s.ask.id);
    await act?.(d, stream, s.seq);
    if (s.ask.kind !== "tool") {
      if (d.choice !== "stop")
        await tellHome(s.ask, text.replied(label), false);
    }
    // A held call that waited for it went through already.
    else if (!act) {
      if (d.choice === "stop") await stopFor(s.ask, d, stop);
      else if (!s.ask.apply || refused(d))
        await tellHome(
          s.ask,
          text.answered(s.ask.tool ?? "", refused(d) ? "deny" : "allow"),
          true,
        );
    }
  }

  const isReply = (e: Entry): e is Entry & { replyTo: number } =>
    e.kind === "message" &&
    e.replyTo !== undefined &&
    e.author.kind !== "system" &&
    e.author.kind !== "agent";
  /** The reply that is being acted on. */
  let replying: Promise<unknown> = Promise.resolve();
  const replies = inbox.consume(`approvals/${member.id}`, async (e) => {
    if (!isReply(e)) return;
    const acted = onReply(e.stream, e.seq, e.replyTo);
    replying = acted.catch(() => undefined);
    await acted;
  });
  // Another process may be the one that consumes a reply to an agent of this one.
  const unhear = inbox.on((e) => {
    if (e.kind !== "appended") return;
    if (isReply(e.entry)) for (const agent of appliers.keys()) sweepSoon(agent);
    // It may be a stop: for those here with a call still to be run.
    else if (e.entry.body.data)
      for (const m of e.stream.members) if (timers.has(m.id)) sweepSoon(m.id);
  });

  // A runtime's wait does not survive its process: what an earlier one left open is closed.
  const ready = replies.ready
    .then(async () => {
      for (const s of await openAsks(inbox, { member: member.id })) {
        if (s.by !== member.id) continue;
        if (s.ask.kind === "tool") {
          // Whether or not its agent comes back, it does not stay open past its time.
          if (s.ask.apply) await sweep(s.ask.for);
          continue;
        }
        if (live.has(s.ask.id)) continue;
        await mark(s, "closed", text.closed);
        await tellHome(s.ask, text.closed, false);
      }
      await tidy();
    })
    .catch(() => undefined);

  const approve: Approve = Object.assign(
    async (r: ApprovalRequest) =>
      r.kind === "tool"
        ? tool(r)
        : r.kind === "runtime"
          ? runtime(r)
          : question(r),
    {
      knowsOnlyFor: true as const,
      withdraw: withdrawAll,
      applies: (agent: string, run: ApplyHeld) => {
        appliers.set(agent, run);
        sweepSoon(agent);
        return () => {
          if (appliers.get(agent) === run) appliers.delete(agent);
        };
      },
    },
  );
  return {
    ready,
    approve,
    grants,
    revoke,
    open: () => [...live.keys()],
    close: () => {
      closed = true;
      for (const t of timers.values()) clearTimeout(t);
      appliers.clear();
      unhear();
      replies.close();
    },
  };
}
