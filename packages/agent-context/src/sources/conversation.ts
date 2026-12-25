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
 *
 * Also here: `conversationResolver` (a message ref resolves to its card)
 * and `conversationCorpus` (every conversation as a search document, one
 * chunk per message, for recall over `@rien7/agent-index`).
 */

import type { Corpus, IndexDoc } from "@rien7/agent-index";
import type { Block } from "../core/blocks.ts";
import { type Card, pageText, type Resolver } from "../core/card.ts";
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
}

/** Every conversation of one agent, read-only: for resolving and recall. */
export interface ConversationArchive {
  /** Live conversations: id → a version that changes whenever its messages do. */
  versions(signal?: AbortSignal): Promise<Map<string, number | string>>;
  /** All messages of a conversation, oldest first. */
  messages(
    conversation: string,
    signal?: AbortSignal,
  ): Promise<readonly ConversationMessage[]>;
  /** A message by its full ref, with its conversation. */
  get(
    ref: string,
  ): Promise<(ConversationMessage & { conversation: string }) | null>;
  /** Up to `before` messages before it and `after` after it, with it, oldest first. Absent: sliced from `messages`. */
  around?(
    conversation: string,
    messageId: string,
    before: number,
    after: number,
  ): Promise<readonly ConversationMessage[]>;
  /** Full refs of messages whose id ends in `suffix` (short references). */
  find?(suffix: string): Promise<string[]>;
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
  return {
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
}

/** The messages around one, from `around` or sliced from all messages. */
export async function messagesAround(
  archive: ConversationArchive,
  conversation: string,
  messageId: string,
  before: number,
  after: number,
): Promise<readonly ConversationMessage[]> {
  if (archive.around)
    return archive.around(conversation, messageId, before, after);
  const all = await archive.messages(conversation);
  const i = all.findIndex((m) => m.id === messageId);
  if (i < 0) return [];
  return all.slice(Math.max(0, i - before), i + after + 1);
}

/** Message refs of `kinds` resolve to cards: the text paged, `from`, `at` and the conversation. */
export function conversationResolver(options: {
  archive: ConversationArchive;
  kinds: readonly string[];
  id?: string;
}): Resolver {
  const { archive } = options;
  const resolver: Resolver = {
    id: options.id ?? "conversation",
    kinds: options.kinds,
    async resolve(ref, { budget, cursor }) {
      const m = await archive.get(ref.text);
      if (!m) return null;
      const page = pageText(m.text, budget, cursor);
      const card: Card = {
        ref: ref.text,
        kind: ref.kind,
        at: m.at,
        attrs: { from: m.from, conversation: m.conversation },
        text: page.text,
      };
      if (page.more !== undefined) card.more = page.more;
      return card;
    },
  };
  const find = archive.find?.bind(archive);
  if (find)
    resolver.find = async (kind, suffix) =>
      (await find(suffix))
        .filter((r) => r.startsWith(`${kind}/`))
        .map((r) => r.slice(kind.length + 1));
  return resolver;
}

/** Every conversation as a search document; chunk id = message id, attrs `from` and `ref`. */
export function conversationCorpus(
  archive: ConversationArchive,
  options: { source?: string } = {},
): Corpus {
  const source = options.source ?? "conversation";
  return {
    source,
    versions: (signal) => archive.versions(signal),
    async load(keys, signal) {
      const versions = await archive.versions(signal);
      const out: IndexDoc[] = [];
      for (const key of keys) {
        const version = versions.get(key);
        if (version === undefined) continue;
        const messages = await archive.messages(key, signal);
        out.push({
          source,
          key,
          version,
          chunks: messages
            .filter((m) => m.text.trim() !== "")
            .map((m) => ({
              id: m.id,
              text: m.text,
              at: m.at,
              attrs: { from: m.from, ref: m.ref },
            })),
        });
      }
      return out;
    },
  };
}

function firstLine(text: string): string {
  const line = (text.split("\n").find((l) => l.trim() !== "") ?? "").trim();
  if (estimateTokens(line) <= SUMMARY_TOKENS) return line;
  let cut = line;
  while (cut.length > 1 && estimateTokens(`${cut}…`) > SUMMARY_TOKENS)
    cut = cut.slice(0, Math.floor(cut.length * 0.8));
  return `${cut}…`;
}
