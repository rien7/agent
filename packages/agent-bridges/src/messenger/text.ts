import { bridgesDefaults } from "../defaults.ts";
import type { FileKind } from "./files.ts";

/** One message of several forwarded as one (Lark's 合并转发), as the record is told it. */
export interface ForwardedMessage {
  /** Who wrote it, where the platform says. */
  name: string | null;
  /** When it was written (ISO), where the platform says. */
  at: string | null;
  /** Its text, with what stands for what is not text (`notTaken`, `sticker`…). */
  text: string;
  /** Of its files, those that are the entry's attachments. */
  kept: FileKind[];
  /** A forward in it: what that holds. */
  forwarded?: ForwardedMessage[];
}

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
  /**
   * Messages forwarded as one, in the order they were written; `more`: how
   * many after them were left out. Null: what they were could not be read.
   */
  forwarded(messages: ForwardedMessage[] | null, more: number): string;
  /** The bot was added to a group, by the entry's author (`IngestInput.added`). */
  added(): string;
}

/** A time as the reader's clock has it, to the minute. */
const minute = (iso: string) => {
  const d = new Date(iso);
  const two = (n: number) => String(n).padStart(2, "0");
  return Number.isNaN(d.getTime())
    ? iso
    : `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
};

function forwardedLines(messages: ForwardedMessage[], more: number): string[] {
  const out = ["[forwarded messages]"];
  for (const m of messages) {
    out.push(`${m.name ?? "someone"}${m.at ? ` (${minute(m.at)})` : ""}:`);
    const body = [
      ...(m.text ? m.text.split("\n") : []),
      ...m.kept.map((k) => `[${k}]`),
      ...(m.forwarded ? forwardedLines(m.forwarded, 0) : []),
    ];
    for (const line of body) out.push(`  ${line}`);
  }
  if (more > 0) out.push(`[${more} more not shown]`);
  return out;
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
  forwarded: (messages, more) =>
    messages === null
      ? "[forwarded messages, which could not be read]"
      : forwardedLines(messages, more).join("\n"),
  added: () => "[added you to this chat]",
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
