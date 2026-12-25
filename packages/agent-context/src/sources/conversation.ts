/**
 * The conversation's recent messages, for a new session's opening.
 *
 * A request is still owed when it is a person's message after the agent's
 * last message and its turn did not complete: it failed, was stopped, was
 * cut off while running, or has not run. Those are marked with a `state`;
 * a completed turn without a reply was handled, and the message that opens
 * the new session is left out (it is about to be sent).
 *
 * Every message is one `opening` block of standing `record`, newer and owed
 * ones kept first when the opening is over budget.
 */

import type { Block } from "../core/blocks.ts";
import type { ContextScope, ContextSource } from "../core/source.ts";
import { estimateTokens } from "../core/tokens.ts";

export interface ConversationMessage {
  /** The message id, as the engine's `send` gets it. */
  id: string;
  /** Where its full text can be fetched (`domain:noun/id`). */
  ref: string;
  from: "person" | "agent" | "system";
  at: string;
  text: string;
  /** How the turn this message started ended; absent when it started none. */
  outcome?: "completed" | "failed" | "stopped" | "running";
}

export interface ConversationLog {
  /** The last `limit` messages of a conversation, oldest first. */
  tail(
    conversation: string,
    limit: number,
  ): Promise<readonly ConversationMessage[]>;
  /** The full text of a message by ref. */
  get?(ref: string): Promise<string | null>;
}

export interface ConversationSourceOptions {
  log: ConversationLog;
  /** Messages shown; default 12. */
  limit?: number;
  id?: string;
}

const SUMMARY_TOKENS = 60;

export type OwedState = "failed" | "stopped" | "interrupted" | "unanswered";

/** The owed state of each message, by id (see the module comment). */
export function owed(
  messages: readonly ConversationMessage[],
): Map<string, OwedState> {
  const out = new Map<string, OwedState>();
  let last = -1;
  messages.forEach((m, i) => {
    if (m.from === "agent") last = i;
  });
  for (const m of messages.slice(last + 1)) {
    if (m.from !== "person" || m.outcome === "completed") continue;
    out.set(
      m.id,
      m.outcome === "failed"
        ? "failed"
        : m.outcome === "stopped"
          ? "stopped"
          : m.outcome === "running"
            ? "interrupted"
            : "unanswered",
    );
  }
  return out;
}

export function conversationSource(
  options: ConversationSourceOptions,
): ContextSource {
  const id = options.id ?? "conversation";
  const limit = options.limit ?? 12;
  const { log } = options;
  const source: ContextSource = {
    id,
    async blocks(scope: ContextScope): Promise<readonly Block[]> {
      if (!scope.opening) return [];
      const trigger = scope.opening.trigger;
      const all = await log.tail(scope.conversation, limit + 1);
      const messages = all.filter((m) => m.id !== trigger).slice(-limit);
      const states = owed(messages);
      return messages.map((m, i): Block => {
        const state = states.get(m.id);
        const b: Block = {
          id: `${id}.${i}`,
          source: id,
          delivery: "opening",
          text: m.text,
          standing: "record",
          priority: (state ? 1000 : 0) + i,
          ref: m.ref,
          attrs: { from: m.from, at: m.at, ...(state ? { state } : {}) },
        };
        const summary = firstLine(m.text);
        if (summary !== m.text) b.summary = summary;
        return b;
      });
    },
  };
  if (log.get) {
    const get = log.get.bind(log);
    source.resolve = (ref) => get(ref);
  }
  return source;
}

function firstLine(text: string): string {
  const line = (text.split("\n").find((l) => l.trim() !== "") ?? "").trim();
  if (estimateTokens(line) <= SUMMARY_TOKENS) return line;
  let cut = line;
  while (cut.length > 1 && estimateTokens(`${cut}…`) > SUMMARY_TOKENS)
    cut = cut.slice(0, Math.floor(cut.length * 0.8));
  return `${cut}…`;
}
