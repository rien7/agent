/**
 * The run of one conversation of an agent, on its assembled parts: what wakes
 * it, its turns, the runtime's own requests, "typing" while it answers. The
 * main run and every other (`AgentOptions.runs`) are made here, the same way.
 * Not exported by the package.
 */

import type {
  Attachment,
  FileUse,
  Inbox,
  InboxFiles,
  InboxItem,
  InboxText,
} from "@rien7/agent-inbox";
import {
  answerReminder,
  createRun,
  defaultClassify,
  type Run,
  type RunImage,
  type RunOptions,
  type RunStore,
  resendOverflow,
  retryTransient,
  type WakeClass,
} from "@rien7/agent-run";
import type { AgentOptions } from "./agent.ts";
import type {
  Approve,
  Assembled,
  QuestionAnswer,
  RuntimeDecision,
  TurnScope,
} from "./types.ts";
import { showTyping } from "./typing.ts";

/** A run that is made after what needs it: its parts are built with this, and it is told once it is there. */
export interface LateRun {
  turn(): TurnScope | null;
  focus(): readonly string[];
  poke(): void;
  stop(): Promise<void>;
  background(name: string, task: (signal: AbortSignal) => Promise<void>): void;
  is(run: Run): void;
}

export function lateRun(o: {
  agent: string;
  conversation: string;
  /** Null: the main one. */
  run: string | null;
}): LateRun {
  let run: Run | null = null;
  const waiting: Parameters<Run["background"]>[] = [];
  return {
    turn() {
      const s = run?.scope();
      return s
        ? {
            agent: o.agent,
            conversation: o.conversation,
            turn: s.turn,
            ...(s.stream === undefined ? {} : { stream: s.stream }),
            ...(s.read ? { read: s.read } : {}),
            ...(o.run === null ? {} : { run: o.run }),
          }
        : null;
    },
    focus: () => run?.focus() ?? [],
    poke: () => run?.poke(),
    stop: async () => run?.stop(),
    background(name, task) {
      if (run) run.background(name, task);
      else waiting.push([name, task]);
    },
    is(r) {
      run = r;
      for (const w of waiting.splice(0)) r.background(...w);
    },
  };
}

/** An image attachment through the host's `open`. */
const imageOf =
  (
    reader: string,
    open: NonNullable<InboxFiles["open"]>,
    of: Pick<FileUse, "inbox" | "run">,
  ) =>
  async (
    a: Attachment,
    at: { stream: string; seq: number },
  ): Promise<RunImage | null> => {
    if (!a.mediaType?.startsWith("image/")) return null;
    const path = await open(a, reader, { ...of, ...at }).catch(() => null);
    return path ? { path, mediaType: a.mediaType } : null;
  };

export interface DrivenRun {
  run: Run;
  answer(requestId: string, decision: RuntimeDecision): Promise<void>;
  /** The runtime's own requests nobody answered yet. */
  asks(requestId: string): boolean;
  close(options?: { forget?: boolean }): Promise<void>;
}

/** What wakes an agent: the plugins' word, the host's, the default. */
export const classifyOf =
  (o: AgentOptions, parts: Pick<Assembled, "classify">) =>
  (item: InboxItem): WakeClass =>
    parts.classify(item) ?? (o.wake?.classify ?? defaultClassify)(item);

export function driveRun(d: {
  options: AgentOptions;
  conversation: string;
  late: LateRun;
  /** Absent: the main one. */
  run?: string;
  /** As this run has it. */
  inbox: Inbox;
  /** The conversation's own. */
  parts: Pick<
    Assembled,
    | "engine"
    | "driver"
    | "source"
    | "turnPolicies"
    | "screen"
    | "carry"
    | "answer"
    | "describe"
    | "answerQuestion"
    | "observeRun"
    | "bindRun"
  >;
  /** The agent's. */
  agent: Pick<Assembled, "classify" | "agentPerMinute" | "mayWrite">;
  words: InboxText;
  store?: RunStore | undefined;
  chat?: string | undefined;
  counts?: RunOptions["counts"];
  approve?: Approve | undefined;
  onApproval?: RunOptions["onApproval"];
}): DrivenRun {
  const { options: o, parts: a, words, approve, late, chat } = d;
  const { onApproval: _, counts: __, ...rest } = o.run ?? {};
  const counts = d.counts ?? o.run?.counts;
  const run = createRun({
    ...rest,
    reader: o.id,
    conversation: d.conversation,
    inbox: d.inbox,
    engine: a.engine,
    driver: a.driver,
    source: a.source,
    words,
    ...(counts ? { counts } : {}),
    ...(chat ? { chat } : {}),
    ...(a.screen && !o.run?.screen ? { screen: a.screen } : {}),
    ...(a.carry && !o.run?.carry
      ? {
          // Steered in, they are the turn's once the runtime took them: its `read` says so.
          carry: async (entries, t) =>
            (await a.carry?.(entries, t.state === "starting" ? t.id : null)) ??
            [],
        }
      : {}),
    ...(o.files?.open && !o.run?.image
      ? {
          image: imageOf(o.id, o.files.open, {
            inbox: d.inbox,
            ...(d.run === undefined ? {} : { run: d.run }),
          }),
        }
      : {}),
    ...(d.store ? { store: d.store } : {}),
    wake: {
      ...(d.agent.agentPerMinute === undefined
        ? {}
        : { agentPerMinute: d.agent.agentPerMinute }),
      ...o.wake,
      classify: classifyOf(o, d.agent),
    },
    ...(approve || d.onApproval
      ? {
          onApproval: (r, t) => {
            d.onApproval?.(r, t);
            if (approve) void askRuntime(approve, r);
          },
        }
      : {}),
    policies: [
      ...a.turnPolicies,
      ...(o.turnPolicies ?? [
        answerReminder({ text: words }),
        retryTransient(),
        resendOverflow(),
      ]),
    ],
    ...(o.now ? { now: () => (o.now as () => Date)().getTime() } : {}),
  });
  a.bindRun(run);
  late.is(run);
  const unobserve = run.on((e) => a.observeRun(e));
  const untype = showTyping({
    run,
    inbox: d.inbox,
    bridges: o.bridges ?? [],
    mayWrite: d.agent.mayWrite,
  });
  const answer = async (requestId: string, decision: RuntimeDecision) => {
    if (!a.answer) throw new Error("the runtime cannot answer its requests");
    await a.answer(requestId, decision);
  };
  // The runtime's own requests: open until answered, withdrawn or the turn ends.
  const open = new Map<string, AbortController>();
  const settle = (id: string) => {
    open.get(id)?.abort();
    open.delete(id);
  };
  const offDriver = a.driver.events((e) => {
    if (e.kind === "approval_answered") settle(e.requestId);
    else if (e.kind === "turn_ended" || e.kind === "exited")
      for (const id of [...open.keys()]) settle(id);
  });
  async function askRuntime(
    approve: Approve,
    r: { requestId: string; type: string },
  ) {
    const id = r.requestId;
    const ctrl = new AbortController();
    open.set(id, ctrl);
    const once = <A>(f: (x: A) => Promise<void>) => {
      let done = false;
      return async (x: A) => {
        if (done || ctrl.signal.aborted) return;
        done = true;
        await f(x);
      };
    };
    try {
      const ask = a.describe
        ? await a.describe(id)
        : { kind: "approval" as const };
      if (ask === null) return settle(id);
      if (ask.kind === "question") {
        const reply = a.answerQuestion;
        if (!reply) return;
        const respond = once((x: QuestionAnswer) => reply(id, x));
        const said = await approve({
          kind: "question",
          agent: o.id,
          turn: late.turn(),
          requestId: id,
          type: r.type,
          questions: ask.questions,
          signal: ctrl.signal,
          answer: respond,
        });
        if (said === "deny") await respond({ declined: true });
        return;
      }
      const respond = once((x: RuntimeDecision) => answer(id, x));
      const said = await approve({
        kind: "runtime",
        agent: o.id,
        turn: late.turn(),
        requestId: id,
        type: r.type,
        ask,
        signal: ctrl.signal,
        answer: respond,
      });
      if (said === "allow" || said === "deny") await respond(said);
    } catch {
      // Unanswered: the runtime's own timeout or the watchdog ends it.
    }
  }
  return {
    run,
    answer,
    asks: (id) => run.activity().approvals.some((x) => x.requestId === id),
    async close(options) {
      untype();
      unobserve();
      offDriver();
      for (const id of [...open.keys()]) settle(id);
      await run.close(options);
    },
  };
}
