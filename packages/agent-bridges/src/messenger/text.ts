import { bridgesDefaults } from "../defaults.ts";
import type { FileKind } from "./files.ts";

/** What stands in a message for what is not text. All replaceable: the host knows its reader's language. */
export interface MessengerText {
  /** Before a message that quotes another. Null: only the record's own link (`replyTo`) says so, where there is one. */
  quote(text: string): string | null;
  /** A file that came and is not attached. `not_kept`: the host takes none of these. */
  notTaken(
    file: { kind: FileKind; name: string | null },
    why: "failed" | "too_large" | "not_kept",
  ): string;
  /** To the other side: a file that could not be sent. */
  notSent(file: { name: string }): string;
  /** A voice message, as the platform wrote it down; null when it did not. */
  voice(words: string | null): string;
  sticker(emoji: string | null): string;
  /** A message of a kind that is not taken (a place, a poll…). */
  other(): string;
}

export const messengerText: MessengerText = {
  quote: (text) => `[in reply to: ${text}]`,
  notTaken: ({ kind, name }, why) =>
    `[${kind}${name ? ` "${name}"` : ""}: ${
      {
        failed: "it could not be fetched",
        too_large: "it is too large to take",
        not_kept: "files of this kind are not taken here",
      }[why]
    }]`,
  notSent: ({ name }) => `[${name}: this file could not be sent]`,
  voice: (words) =>
    words === null
      ? "[voice message, not written down]"
      : `[voice message] ${words}`,
  sticker: (emoji) => (emoji ? `[sticker ${emoji}]` : "[sticker]"),
  other: () => "[a message of a kind that is not taken here]",
};

/** What is quoted, cut to size. */
export const quoted = (text: string) =>
  text.slice(0, bridgesDefaults.messenger.quoteChars);

/** Targets that mean something outside this record. */
const outside = /^(https?:\/\/|mailto:|tel:)/i;

/**
 * Markdown as plain text, for a chat that shows it as written: no markers,
 * links as `text (url)`. A link to something else than the web (a reference
 * of the record) is only its text. What is in code stays as it is. Never
 * longer than what it was given.
 */
export function plainText(markdown: string): string {
  const code: string[] = [];
  const keep = (text: string) => `\uE000${code.push(text) - 1}\uE000`;
  const link = (text: string, url: string) =>
    outside.test(url) ? (text ? `${text} (${url})` : url) : text;
  return markdown
    .replaceAll("\uE000", "")
    .replace(/```[^\n]*\n([\s\S]*?)```/g, (_, body: string) => keep(body))
    .replace(/`([^`\n]+)`/g, (_, body: string) => keep(body))
    .replace(/!?\[([^\]]*)\]\(([^)\s]+)\)/g, (_, t: string, u: string) =>
      link(t.trim(), u),
    )
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^[^\S\n]*>[^\S\n]?/gm, "")
    .replace(/^[^\S\n]*(-{3,}|\*{3,})[^\S\n]*$/gm, "")
    .replace(/^([^\S\n]*)[-*+][^\S\n]+/gm, "$1• ")
    .replace(/(\*\*|__)(?!\s)(.+?)\1/g, "$2")
    .replace(/(^|[^*\w])\*(?!\s)([^*\n]+?)\*(?!\w)/g, "$1$2")
    .replace(/~~(.+?)~~/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/\uE000(\d+)\uE000/g, (_, n: string) => code[Number(n)] ?? "")
    .trim();
}
