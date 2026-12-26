/**
 * Asks: a request someone must answer (may an agent go ahead, what does the
 * person choose), written as entries so it is in the record and reaches
 * channels like any other entry. Nothing else is stored: an ask's state is
 * read off its stream.
 *
 * - The ask is an `event` with `data.ask`, written by a system member.
 *   Channels show its options as buttons; `text` reads on its own where
 *   they cannot.
 * - The answer replies to it (`replyTo`): an `event` with `data.answer`
 *   (`answerAsk`, a button), or a plain message whose text is an option's
 *   id or label, or free text when the ask takes it.
 * - An ask that can no longer be answered (the runtime stopped waiting) is
 *   closed with `data.ask_closed`.
 * - When it is asked away from the stream of the member it is for (a
 *   worker's, asked where people are), that stream gets `data.ask_pending`,
 *   then the answer (`data.answer`) or the close: its work waits meanwhile.
 *
 * Who may answer is the ask's `who`, else the stream's people.
 *
 * Pure contract plus small helpers over `Inbox`.
 */

import type { Inbox } from "./inbox.ts";
import type { ViewEntry } from "./project.ts";
import type { EntryBody, Member } from "./types.ts";

export interface AskOption {
  id: string;
  label: string;
}

export interface AskData {
  id: string;
  /** The member it is asked for (whose work waits on it). */
  for: string;
  /** `tool`: a held tool call; `approval`: a runtime's permission request; `question`: a runtime's question. */
  kind: "tool" | "approval" | "question";
  title: string;
  options: AskOption[];
  /** Free text answers it too. */
  text?: boolean;
  /** Member ids who may answer; absent: the stream's people. */
  who?: string[];
}

export interface AnswerData {
  ask: string;
  for: string;
  kind: AskData["kind"];
  /** An option's id. */
  choice?: string;
  /** Free text. */
  text?: string;
  /** Who answered. */
  by: string;
}

/** Written in the stream of the member it is for, when the ask is elsewhere: its work waits. */
export interface AskPendingData {
  ask: string;
  for: string;
  /** Where it was asked. */
  stream: string;
}

export interface AskClosedData {
  ask: string;
  for: string;
  reason: string;
}

export const askOf = (e: { data?: Record<string, unknown> }) =>
  e.data?.ask as AskData | undefined;
export const answerOf = (e: { data?: Record<string, unknown> }) =>
  e.data?.answer as AnswerData | undefined;
export const askClosedOf = (e: { data?: Record<string, unknown> }) =>
  e.data?.ask_closed as AskClosedData | undefined;
export const askPendingOf = (e: { data?: Record<string, unknown> }) =>
  e.data?.ask_pending as AskPendingData | undefined;

/** The ask as an entry body: its title, then its options, so it reads without buttons. */
export function askBody(ask: AskData): EntryBody {
  const opts = ask.options.map((o) => `[${o.id}] ${o.label}`).join("  ");
  return {
    text: opts ? `${ask.title}\n${opts}` : ask.title,
    data: { ask: { ...ask } },
  };
}

/** May `member` answer `ask` in a stream with these members? */
export function mayAnswer(
  ask: AskData,
  member: Member,
  members: readonly Member[],
): boolean {
  if (ask.who) return ask.who.includes(member.id);
  return member.kind === "person" && members.some((m) => m.id === member.id);
}

/**
 * Read an entry as an answer to `ask`: an answer event replying to it, or a
 * message replying to it whose text is an option (id or label, any case),
 * or any text when the ask takes it. Undefined: not an answer.
 */
export function readAnswer(
  ask: AskData,
  askSeq: number,
  entry: Pick<ViewEntry, "kind" | "text" | "data" | "replyTo" | "author">,
): AnswerData | undefined {
  if (entry.replyTo !== askSeq) return undefined;
  const a = answerOf(entry);
  if (a) return a.ask === ask.id ? a : undefined;
  if (entry.kind !== "message") return undefined;
  const t = entry.text.trim();
  const low = t.toLowerCase();
  const opt = ask.options.find(
    (o) => o.id.toLowerCase() === low || o.label.toLowerCase() === low,
  );
  const base = {
    ask: ask.id,
    for: ask.for,
    kind: ask.kind,
    by: entry.author.id,
  };
  if (opt) return { ...base, choice: opt.id };
  if (ask.text && t) return { ...base, text: t };
  return undefined;
}

/** Answer an ask with a choice or text (a button press, a host UI). */
export async function answerAsk(
  inbox: Inbox,
  stream: string,
  input: {
    ask: AskData;
    askSeq: number;
    by: string;
    choice?: string;
    text?: string;
  },
) {
  const label =
    input.choice !== undefined
      ? (input.ask.options.find((o) => o.id === input.choice)?.label ??
        input.choice)
      : (input.text ?? "");
  const answer: AnswerData = {
    ask: input.ask.id,
    for: input.ask.for,
    kind: input.ask.kind,
    by: input.by,
    ...(input.choice === undefined ? {} : { choice: input.choice }),
    ...(input.text === undefined ? {} : { text: input.text }),
  };
  return inbox.append(
    stream,
    {
      author: input.by,
      kind: "event",
      replyTo: input.askSeq,
      body: { text: label, data: { answer: { ...answer } } },
    },
    { basis: null },
  );
}

export interface AskState {
  ask: AskData;
  seq: number;
  state: "open" | "answered" | "closed";
  answer?: AnswerData;
}

/** The asks in a stream's recent entries, with their state. */
export async function asksIn(
  inbox: Inbox,
  stream: string,
  limit = 200,
): Promise<AskState[]> {
  const st = await inbox.stream(stream);
  if (!st) return [];
  const entries = await inbox.history(stream, { limit });
  const out = new Map<string, AskState>();
  for (const e of entries) {
    const ask = askOf(e);
    if (ask) {
      out.set(ask.id, { ask, seq: e.seq, state: "open" });
      continue;
    }
    const closed = askClosedOf(e);
    if (closed) {
      const s = out.get(closed.ask);
      if (s?.state === "open") s.state = "closed";
      continue;
    }
    for (const s of out.values()) {
      if (s.state !== "open") continue;
      const a = readAnswer(s.ask, s.seq, e);
      if (a && mayAnswer(s.ask, e.author, st.members)) {
        s.state = "answered";
        s.answer = a;
      }
    }
  }
  return [...out.values()];
}
