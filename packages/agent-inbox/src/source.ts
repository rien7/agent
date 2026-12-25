/**
 * The inbox as a context source (`@rien7/agent-context`), at turn delivery:
 *
 * - each stream the turn is about: its unread entries in full, oldest
 *   first, within a budget, then how many are left;
 * - the rest of the inbox: one line each, waiting ones first.
 *
 * A source reads and never writes, so nothing is marked read here: `commit`
 * moves each shown stream's `seen` once the host knows the turn started
 * (a turn that never reached the runtime leaves them unread).
 */

import type {
  Block,
  ContextScope,
  ContextSource,
} from "@rien7/agent-context/core";
import type { Inbox } from "./inbox.ts";
import { entryLine, itemLine } from "./tools.ts";
import { ref } from "./types.ts";

export interface InboxSourceOptions {
  inbox: Inbox;
  /** The reader a conversation reads as. */
  reader: (conversation: string) => string;
  /** The streams the conversation's current turn is about. */
  focus?: (conversation: string) => readonly string[];
  /** Characters of entries per focused stream; default 6000. */
  maxChars?: number;
  /** Most inbox lines; default 20. */
  lines?: number;
  id?: string;
}

export interface InboxSource extends ContextSource {
  /** Mark what the last blocks for this conversation showed as seen. */
  commit(conversation: string): Promise<void>;
}

export function inboxSource(options: InboxSourceOptions): InboxSource {
  const id = options.id ?? "inbox";
  const shown = new Map<string, { stream: string; through: number }[]>();
  return {
    id,
    async blocks(scope: ContextScope): Promise<Block[]> {
      const reader = options.reader(scope.conversation);
      const focus = [...(options.focus?.(scope.conversation) ?? [])];
      const blocks: Block[] = [];
      const marks: { stream: string; through: number }[] = [];
      for (const [i, stream] of focus.entries()) {
        const page = await options.inbox.read(reader, stream, {
          peek: true,
          maxChars: options.maxChars ?? 6000,
          limit: 50,
        });
        if (page.entries.length === 0) continue;
        marks.push({ stream, through: page.through });
        const st = await options.inbox.stream(stream);
        const lines = page.entries.map(entryLine);
        if (page.remaining > 0)
          lines.push(
            `${page.remaining} more unread: read them with inbox_read.`,
          );
        blocks.push({
          id: `${id}.focus.${i}`,
          source: id,
          delivery: "turn",
          text: lines.join("\n"),
          summary: `${page.entries.length} new in ${st?.title ?? stream}`,
          ref: ref.stream(stream),
          standing: "record",
          priority: 10,
          attrs: {
            stream,
            kind: st?.kind ?? "stream",
            through: String(page.through),
          },
        });
      }
      shown.set(scope.conversation, marks);
      const items = (await options.inbox.list(reader)).filter(
        (it) => !focus.includes(it.stream),
      );
      if (items.length > 0) {
        const max = options.lines ?? 20;
        const lines = items.slice(0, max).map((it) => itemLine(it, scope.now));
        if (items.length > max)
          lines.push(`${items.length - max} more: inbox_check lists them all.`);
        blocks.push({
          id: `${id}.list`,
          source: id,
          delivery: "turn",
          text: lines.join("\n"),
          summary: `${items.length} streams need attention`,
          standing: "live",
          attrs: {
            waiting: String(items.filter((it) => it.waiting > 0).length),
          },
        });
      }
      return blocks;
    },
    async commit(conversation) {
      const marks = shown.get(conversation) ?? [];
      shown.delete(conversation);
      const reader = options.reader(conversation);
      for (const m of marks)
        await options.inbox.seen(reader, m.stream, m.through);
    },
  };
}
