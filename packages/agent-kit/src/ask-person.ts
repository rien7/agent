/**
 * `ask_person`: the agent asks the people in a stream to choose. The ask is
 * the agent's own message with `data.ask` (kind `agent`), so it reads as
 * text and offers its options as buttons where the bridge has them
 * (`askActions`). The tool does not wait: the answer is a person's reply
 * to it, which wakes the agent like any message (a reply to its own entry
 * awaits it). Once answered, the agent's ask is edited to show the outcome,
 * and its buttons go.
 */

import {
  type Entry,
  entryLine,
  hashKey,
  type Inbox,
  InboxError,
} from "@rien7/agent-inbox";
import { defineTool, fail, ok, s, type Tool } from "@rien7/agent-tools";
import { type AskData, askAt, askBody } from "./asks.ts";
import { kitDefaults } from "./defaults.ts";

export interface AskScope {
  reader: string;
  stream?: string;
  turn?: string;
}

export interface AskPersonText {
  /** The ask once answered: under its question. */
  answered(label: string, by: string): string;
}

export const askPersonText: AskPersonText = {
  answered: (label) => `→ ${label}`,
};

const STREAM_PREFIX = "inbox:stream/";

export function askPersonTool(
  inbox: Inbox,
  /** Defaults: kitDefaults.askPerson. `lasting`: which labels grant lastingly, in the host's words; one cannot be recommended. */
  options: {
    prefix?: string;
    lasting?: (label: string) => boolean;
    now?: () => Date;
  } = {},
): Tool<AskScope> {
  const lasting = options.lasting ?? kitDefaults.askPerson.lasting;
  const now = options.now ?? (() => new Date());
  return defineTool({
    name: `${options.prefix ?? kitDefaults.askPerson.prefix}ask_person`,
    description:
      "Ask the people in a stream to choose between options. Returns at once: the answer comes later as a reply to the ask (its text is the option chosen, or their own words when `text` is true). Ask one thing per call. Default target: the stream this turn is about; `to`: only these members may answer, and they are mentioned.",
    input: s.object({
      question: s.string().describe("What to ask."),
      options: s
        .array(s.string(), { min: 1, max: 8 })
        .describe("The choices, as short labels."),
      recommended: s
        .string()
        .describe(
          "The option you would choose, as in `options`; not one that grants something for good.",
        )
        .optional(),
      text: s.boolean().describe("Their own words answer it too.").optional(),
      to: s
        .array(s.string(), { min: 1, max: 10 })
        .describe("Member ids who may answer.")
        .optional(),
      target: s
        .string()
        .describe("A stream ref (inbox:stream/<id>).")
        .optional(),
    }),
    effect: "write",
    external: true,
    // The append is keyed by turn, stream and question: done again, it returns the entry.
    callKey: false,
    run: async (input, ctx) => {
      const reader = ctx.scope.reader;
      const raw = input.target?.trim();
      const stream = raw
        ? raw.startsWith(STREAM_PREFIX)
          ? raw.slice(STREAM_PREFIX.length)
          : raw
        : ctx.scope.stream;
      if (!stream)
        return fail("invalid_input", "no target: pass a stream ref", {
          issues: [{ path: "target", message: "required here" }],
        });
      const question = input.question.trim();
      const labels = input.options.map((o) => o.trim());
      if (!question || labels.some((l) => !l))
        return fail("invalid_input", "the question and options need text", {
          issues: [{ path: "question", message: "required" }],
        });
      const st = await inbox.stream(stream);
      if (!st) return fail("not_found", `no stream ${stream}`);
      for (const id of input.to ?? [])
        if (!st.members.some((m) => m.id === id && m.kind === "person"))
          return fail("invalid_input", `${id} is not a person in the stream`, {
            issues: [{ path: "to", message: "not a person here" }],
          });
      const options = labels.map((label, i) => ({
        id: String(i + 1),
        label,
        ...(lasting(label) ? { lasting: true } : {}),
      }));
      const best = input.recommended?.trim();
      const recommended = options.find((o) => o.label === best);
      if (best !== undefined && (!recommended || recommended.lasting))
        return fail(
          "invalid_input",
          recommended
            ? "an option that grants something for good cannot be recommended"
            : "the recommended option is not one of the options",
          { issues: [{ path: "recommended", message: "not allowed" }] },
        );
      const ask: AskData = {
        id: `a${hashKey(`${reader}\u0000${stream}\u0000${question}\u0000${now().toISOString()}`)}`,
        for: reader,
        kind: "agent",
        title: question,
        options,
        ...(recommended ? { recommended: recommended.id } : {}),
        ...(input.text ? { text: true } : {}),
        ...(input.to ? { who: [...input.to] } : {}),
      };
      const key =
        ctx.scope.turn === undefined
          ? undefined
          : hashKey(
              `${ctx.scope.turn}\u0000${stream}\u0000ask\u0000${question}\u0000${labels.join("\u0000")}`,
            );
      try {
        const r = await inbox.append(stream, {
          author: reader,
          body: askBody(ask),
          ...(input.to ? { mentions: [...input.to] } : {}),
          ...(key === undefined ? {} : { key }),
        });
        if (r.status === "held")
          return fail(
            "held",
            "others spoke after what you read; nothing was asked",
            {
              retry: "fix_input",
              details: { entries: r.entries.map(entryLine) },
            },
          );
        return ok(
          { seq: r.entry.seq, id: r.entry.id },
          `Asked as #${r.entry.seq}. The answer will come as a reply to it.`,
        );
      } catch (e) {
        if (e instanceof InboxError)
          return fail(
            e.code === "not_member" || e.code === "denied"
              ? "denied"
              : e.code === "not_found"
                ? "not_found"
                : "invalid_input",
            e.message,
          );
        throw e;
      }
    },
  });
}

/**
 * Show the outcome on `agent`'s asks as they are answered: an edit by the
 * agent. Replies are read by an inbox consumer (`asks/<agent>`), so one
 * given while no process ran is shown when the next starts. Returns the
 * unsubscribe.
 */
export function watchAgentAsks(
  inbox: Inbox,
  agent: string,
  text: AskPersonText = askPersonText,
): () => void {
  const onReply = async (stream: string, e: Entry) => {
    const st = await askAt(inbox, stream, e.replyTo as number);
    if (!st || st.by !== agent || st.ask.kind !== "agent" || st.ask.done)
      return;
    const d = st.decision;
    if (d.state !== "answered" || d.seq !== e.seq) return;
    const label =
      d.choice !== undefined
        ? (st.ask.options.find((o) => o.id === d.choice)?.label ?? d.choice)
        : (d.text ?? "");
    await inbox.append(
      stream,
      {
        author: agent,
        kind: "edit",
        target: st.seq,
        body: askBody(
          { ...st.ask, done: "answered" },
          text.answered(label, d.by),
        ),
      },
      { basis: null },
    );
  };
  const replies = inbox.consume(`asks/${agent}`, async (e) => {
    if (e.kind !== "message" || e.replyTo === undefined) return;
    if (e.author.kind !== "person") return;
    await onReply(e.stream, e);
  });
  return () => replies.close();
}
