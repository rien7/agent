/**
 * Asks: a question someone must answer (may an agent go ahead, which option
 * does the person choose), kept as ordinary entries. The inbox knows nothing
 * of them:
 *
 * - The ask is an entry (`event`) by a system member, with `data.ask`; its
 *   text lists the options, so it reads where there are no buttons
 *   (`askActions` offers them as `OutPart.actions` where there are).
 * - The answer is a person's ordinary reply to it (`replyTo`): its text is
 *   an option's id or label (any case), or free text when the ask takes it.
 * - When it can no longer be answered, the asker edits it (`done: "closed"`);
 *   once answered, the edit only shows the outcome.
 *
 * What was decided is read off the record (`decisionOf`): the first reply,
 * in stream order, by someone who may answer, that is an answer. Nothing
 * else stores it.
 */

import type {
  Entry,
  EntryBody,
  Exchange,
  Inbox,
  MarkRule,
  Member,
  ViewEntry,
} from "@rien7/agent-inbox";
import type { OutAction } from "@rien7/agent-inbox/bridges";
import { kitDefaults } from "./defaults.ts";

export interface AskOption {
  id: string;
  label: string;
  /** Choosing it grants beyond this once ("always"); it can never be `recommended`. */
  lasting?: boolean;
}

export interface AskData {
  id: string;
  /** The member it is asked for (whose work waits on it). */
  for: string;
  /** `tool`: a held tool call; `approval`: a runtime's permission request; `question`: a runtime's question; `agent`: the agent's own (`ask_person`), posted by it; `worker`: a question of a crew's worker (`home` is its task). */
  kind: "tool" | "approval" | "question" | "agent" | "worker";
  title: string;
  options: AskOption[];
  /**
   * The option (its id) whoever asks would choose, for a host to show so. It
   * decides nothing. Never one that grants lastingly: writing such an ask
   * throws, and one read from the record comes without it.
   */
  recommended?: string;
  /** The task that asks, for `kind: "worker"`. */
  task?: { ref: string; title: string };
  /** Free text answers it too. */
  text?: boolean;
  /** Member ids who may answer; absent: the stream's people. */
  who?: string[];
  /** Set by the asker's edit: `closed` (nobody waits for it now), `answered` (shown). */
  done?: "answered" | "closed";
  /** With `done: "answered"`: who answered it elsewhere, not by a reply to it. */
  answeredBy?: string;
  /** The held tool, for `kind: "tool"`. */
  tool?: string;
  /** The held call is run on an allowing answer; the agent need not call again. */
  apply?: true;
  /** Where the member it is for waits, when not here: told there when it is over (with `resumed` as data). */
  home?: {
    stream: string;
    resumed?: Record<string, unknown>;
    /** Data for the entry that stops the requester's work there, on a "deny and stop" (`by` is set to who answered). */
    stopped?: Record<string, unknown>;
    /** That entry's key. Taken by another: the work it was asked for is over already, and the refusal is only that. */
    stopKey?: string;
    /** The stream the call was about, when that is not this one. */
    about?: string;
  };
}

/** Why the ask's `recommended` cannot stand; undefined: it can, or there is none. */
function badRecommendation(ask: AskData): string | undefined {
  if (ask.recommended === undefined) return undefined;
  const o = ask.options.find((x) => x.id === ask.recommended);
  if (!o) return `no option ${ask.recommended} to recommend`;
  if (o.lasting || o.id === LASTING)
    return `option ${o.id} grants lastingly: it cannot be recommended`;
  return undefined;
}

/** The id of the option that grants lastingly, in approvals' asks. */
export const LASTING = "always";

export function askOf(e: {
  data?: Record<string, unknown>;
}): AskData | undefined {
  const ask = e.data?.ask as AskData | undefined;
  if (!ask || badRecommendation(ask) === undefined) return ask;
  const { recommended: _, ...rest } = ask;
  return rest;
}

/**
 * The ask as an entry body: its title, then its options, so it reads without
 * buttons. Throws when `recommended` is no option of it, or a lasting one.
 */
export function askBody(ask: AskData, status?: string): EntryBody {
  const bad = badRecommendation(ask);
  if (bad) throw new Error(bad);
  const opts = ask.options.map((o) => `[${o.id}] ${o.label}`).join("  ");
  const tail = status ?? opts;
  return {
    text: tail ? `${ask.title}\n${tail}` : ask.title,
    data: { ask: { ...ask } },
  };
}

/** For `createInbox({ actions })`: an open ask's options as buttons, the recommended one first; none once it is done. */
export function askActions(entry: Entry): OutAction[] | undefined {
  const ask = askOf(entry.body);
  if (!ask) return undefined;
  if (ask.done) return [];
  const first = (o: AskOption) => (o.id === ask.recommended ? 0 : 1);
  return [...ask.options]
    .sort((a, b) => first(a) - first(b))
    .map(({ id, label }) => ({ id, label }));
}

/** May `member` answer `ask` in a stream with these members? Agents never do. */
export function mayAnswer(
  ask: AskData,
  member: Member,
  members: readonly Member[],
): boolean {
  if (ask.who) return ask.who.includes(member.id);
  return member.kind === "person" && members.some((m) => m.id === member.id);
}

export interface AskChoice {
  /** An option's id. */
  choice?: string;
  /** Free text. */
  text?: string;
}

/** Read a reply's text as an answer to `ask`: an option (id or label, any case), else free text if it takes it. */
export function readChoice(ask: AskData, text: string): AskChoice | undefined {
  const t = text.trim();
  const low = t.toLowerCase();
  const opt = ask.options.find(
    (o) => o.id.toLowerCase() === low || o.label.toLowerCase() === low,
  );
  if (opt) return { choice: opt.id };
  if (ask.text && t) return { text: t };
  return undefined;
}

export type Decision =
  | { state: "open" }
  | { state: "closed" }
  | (AskChoice & {
      state: "answered";
      /** Who answered. */
      by: string;
      /** The answering entry. */
      seq: number;
      at: string;
    });

/**
 * What was decided on an ask, from its stream: `ask` as seen now (edits
 * folded in), `after`: the entries after it, oldest first. Only members
 * write in a stream, so a reply's author was one when it was given: it
 * stands when they leave.
 */
export function decisionOf(
  ask: Pick<ViewEntry, "seq" | "data">,
  after: readonly Pick<
    ViewEntry,
    "seq" | "kind" | "text" | "replyTo" | "author" | "at"
  >[],
): Decision {
  const data = askOf(ask);
  if (!data) return { state: "closed" };
  // Which answer counts is settled in its task: one that came here second, or too late, is none.
  if (data.kind === "worker" && (data.answeredBy || data.done === "closed"))
    return { state: "closed" };
  for (const e of after) {
    if (e.replyTo !== ask.seq || e.kind !== "message") continue;
    if (!mayAnswer(data, e.author, [e.author])) continue;
    const c = readChoice(data, e.text);
    if (c)
      return { ...c, state: "answered", by: e.author.id, seq: e.seq, at: e.at };
  }
  return data.done === "closed" ? { state: "closed" } : { state: "open" };
}

export interface AskState {
  ask: AskData;
  seq: number;
  /** Who posted it. */
  by: string;
  decision: Decision;
}

const stateOf = ({ entry, replies }: Exchange): AskState | null => {
  const ask = askOf(entry);
  return ask
    ? {
        ask,
        seq: entry.seq,
        by: entry.author.id,
        decision: decisionOf(entry, replies),
      }
    : null;
};

/** The ask at `seq` in `stream` and what was decided on it, however long after it; null: no ask there (an edit of one is none). */
export async function askAt(
  inbox: Inbox,
  stream: string,
  seq: number,
): Promise<AskState | null> {
  const at = await inbox.about(stream, seq);
  return at && stateOf(at);
}

/** An ask nobody has answered, and who asked it has not ended. */
export interface OpenAsk extends AskState {
  stream: string;
  /** When it was asked. */
  at: string;
}

/** Entries by others can carry anything as `data.ask`. */
const wellFormed = (ask: unknown): boolean =>
  typeof ask === "object" &&
  ask !== null &&
  Array.isArray((ask as AskData).options) &&
  (ask as AskData).options.every(
    (o) => typeof o?.id === "string" && typeof o.label === "string",
  );

/** The asks that are open: no answer to it, not ended by its asker, not taken back. */
const OPEN: MarkRule = {
  name: "asks/open",
  may: (e) => wellFormed(e.body.data?.ask),
  has(at) {
    const { entry } = at;
    if (entry.retracted || !wellFormed(entry.data?.ask)) return false;
    const s = stateOf(at);
    return s !== null && !s.ask.done && s.decision.state === "open";
  },
};

/**
 * The asks still open in a stream, or in every stream `member` is in, however
 * old, oldest first. Read from the record; which entries to read is kept by
 * the inbox (`Inbox.marked`), so it does not go through the history: only the
 * first call on a record does, once.
 */
export async function openAsks(
  inbox: Inbox,
  of: { stream: string } | { member: string },
): Promise<OpenAsk[]> {
  return (await inbox.marked(OPEN, of)).flatMap((m) => {
    const s = stateOf(m);
    return s ? [{ ...s, stream: m.stream.id, at: m.entry.at }] : [];
  });
}

/** The asks in a stream's recent entries, answered ones too, with what was decided on each (for those that wait, however old: `openAsks`). `limit` default: kitDefaults.asks.limit. */
export async function asksIn(
  inbox: Inbox,
  stream: string,
  limit: number = kitDefaults.asks.limit,
): Promise<AskState[]> {
  const st = await inbox.stream(stream);
  if (!st) return [];
  const entries = await inbox.history(stream, {
    before: st.seq + 1,
    limit,
  });
  const out: AskState[] = [];
  entries.forEach((e, i) => {
    const ask = askOf(e);
    if (ask)
      out.push({
        ask,
        seq: e.seq,
        by: e.author.id,
        decision: decisionOf(e, entries.slice(i + 1)),
      });
  });
  return out;
}

/** The reply that chooses an option: its label, or its id where another option reads the same. Undefined: no such option. */
function choiceText(ask: AskData, id: string): string | undefined {
  const option = ask.options.find((o) => o.id === id);
  return (
    option && [option.label, id].find((t) => readChoice(ask, t)?.choice === id)
  );
}

/**
 * The asks of a record, for peers of the bridge protocol
 * (`serveBridge({ asks: servedAsks(inbox) })`): what they are told of one,
 * and what an answer by option comes to. Who may answer is `mayAnswer`.
 */
export function servedAsks(inbox: Inbox) {
  return {
    of(entry: Entry, peer: Member, members: readonly Member[]) {
      const ask = askOf(entry.body);
      if (!ask) return undefined;
      const { kind, title, task, recommended, text, who, done } = ask;
      return {
        kind,
        title,
        ...(task ? { task: { ref: task.ref, title: task.title } } : {}),
        options: ask.options.map(({ id, label, lasting }) => ({
          id,
          label,
          ...(lasting ? { lasting: true as const } : {}),
        })),
        ...(recommended === undefined ? {} : { recommended }),
        ...(text ? { text: true as const } : {}),
        ...(who ? { who: [...who] } : {}),
        mayAnswer: mayAnswer(ask, peer, members),
        ...(done ? { done } : {}),
      };
    },
    reply(entry: Entry, option: string) {
      const ask = askOf(entry.body);
      return ask && choiceText(ask, option);
    },
    async open(entry: Entry) {
      const at = await askAt(inbox, entry.stream, entry.seq);
      return at?.decision.state === "open" && at.ask.done === undefined;
    },
  };
}

/** Answer an ask as `by` (a button press, a host's UI): a reply with the option's label. */
export function answerAsk(
  inbox: Inbox,
  stream: string,
  input: { ask: AskData; seq: number; by: string; choice: string },
) {
  const text = choiceText(input.ask, input.choice) ?? input.choice;
  return inbox.append(
    stream,
    { author: input.by, body: { text }, replyTo: input.seq },
    { basis: null },
  );
}
