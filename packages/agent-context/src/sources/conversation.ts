/**
 * A conversation archive read for recall: `conversationResolver` (a message
 * ref resolves to its card) and `conversationCorpus` (every conversation as
 * a search document, one chunk per message, over `@rien7/agent-index`).
 *
 * Recent context after a new session or compaction is the inbox's job
 * (`@rien7/agent-inbox`'s `inboxSource` repeats each focused stream's last
 * read entries), not this module's.
 */

import type { Corpus, IndexDoc } from "@rien7/agent-index";
import { type Card, pageText, type Resolver } from "../core/card.ts";
import { contextDefaults } from "../defaults.ts";

export interface ConversationMessage {
  /** The message id, as the engine's `send` gets it. */
  id: string;
  /** Where its full text can be fetched (`domain:noun/id`). */
  ref: string;
  from: "person" | "agent" | "system";
  at: string;
  text: string;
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
    id: options.id ?? contextDefaults.conversationResolver.id,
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
  const source = options.source ?? contextDefaults.conversationCorpus.source;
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
