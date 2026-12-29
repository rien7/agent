/**
 * The inbox as a context source (`@rien7/agent/context`), at turn delivery:
 *
 * - each stream the turn is about: its unread entries in full, oldest
 *   first, within a budget, then how many are left, and what goes with them
 *   (`carry`);
 * - before them, once per session, its last entries already read: a new
 *   session or a compaction voids what the context held, so the stream's
 *   recent past goes out again then, and not every turn;
 * - the rest of the inbox: one line each, waiting ones first.
 *
 * A source reads and never writes, so nothing is marked read here: `commit`
 * moves each shown stream's `seen` once the host knows the turn started
 * (a turn that never reached the runtime leaves them unread), and returns
 * the unread entries it showed.
 */

import type {
  Block,
  ContextScope,
  ContextSource,
} from "@rien7/agent-context/core";
import { inboxDefaults } from "./defaults.ts";
import type { Inbox } from "./inbox.ts";
import type { Carried, ViewEntry } from "./project.ts";
import {
  entryLine,
  hasAgents,
  type InboxText,
  inboxText,
  itemLine,
} from "./tools.ts";
import { type ReadSpan, ref } from "./types.ts";

export interface InboxSourceOptions {
  inbox: Inbox;
  /** The reader a conversation reads as. */
  reader: (conversation: string) => string;
  /** The streams the conversation's current turn is about. */
  focus?: (conversation: string) => readonly string[];
  /** Characters of entries per focused stream. Default: inboxDefaults.inboxSource.maxChars. */
  maxChars?: number;
  /** Most inbox lines. Default: inboxDefaults.inboxSource.lines. */
  lines?: number;
  /** Entries already read repeated per focused stream, once per session; 0: none. Default: inboxDefaults.inboxSource.recent. */
  recent?: number;
  /** Characters of those. Default: inboxDefaults.inboxSource.recentChars. */
  recentChars?: number;
  /** Streams whose unread entries the turn's own text carries (a chat): no unread block for them, the read ones still repeat. */
  inline?: (conversation: string) => readonly string[];
  /** What goes with the unread entries shown, each in full (`Block.whole`). */
  carry?: (
    entries: readonly ViewEntry[],
    conversation: string,
  ) => Promise<readonly Carried[]>;
  /** The tool names the text points at; default `inboxText()` (no prefix). */
  text?: InboxText;
  /** Default: inboxDefaults.inboxSource.id. */
  id?: string;
}

export interface InboxSource extends ContextSource {
  /** Mark what the last blocks for this conversation showed as seen; returns the unread entries they showed, per stream. */
  commit(conversation: string): Promise<ReadSpan[]>;
}

export function inboxSource(options: InboxSourceOptions): InboxSource {
  const id = options.id ?? inboxDefaults.inboxSource.id;
  const say = options.text ?? inboxText();
  const recent = options.recent ?? inboxDefaults.inboxSource.recent;
  const shown = new Map<
    string,
    { stream: string; from: number; through: number }[]
  >();
  return {
    id,
    async blocks(scope: ContextScope): Promise<Block[]> {
      const reader = options.reader(scope.conversation);
      const focus = [...(options.focus?.(scope.conversation) ?? [])];
      const inline = new Set(options.inline?.(scope.conversation) ?? []);
      const blocks: Block[] = [];
      const marks: { stream: string; from: number; through: number }[] = [];
      // How a stream that is the turn's own text is answered: said once per session.
      const how = inline.size ? say.inline([...inline]) : "";
      if (how)
        blocks.push({
          id: `${id}.inline`,
          source: id,
          delivery: "stable",
          text: how,
          summary: "how inline streams are answered",
          priority: 100,
        });
      for (const [i, stream] of focus.entries()) {
        if (recent > 0) {
          const back = await options.inbox.earlier(reader, stream, {
            limit: recent,
            maxChars:
              options.recentChars ?? inboxDefaults.inboxSource.recentChars,
          });
          if (back.entries.length > 0) {
            const lines = back.entries.map(entryLine);
            if (back.more > 0)
              lines.unshift(say.moreEarlier(back.more, back.from));
            blocks.push({
              id: `${id}.recent.${i}`,
              source: id,
              delivery: "once",
              key: `${id}.recent:${stream}`,
              text: lines.join("\n"),
              summary: `${back.entries.length} already read in ${stream}`,
              ref: ref.stream(stream),
              standing: "record",
              priority: 5,
              attrs: { stream, read: "yes", from: String(back.from) },
            });
          }
        }
        if (inline.has(stream)) continue;
        const page = await options.inbox.read(reader, stream, {
          peek: true,
          maxChars: options.maxChars ?? inboxDefaults.inboxSource.maxChars,
          limit: 50,
        });
        const first = page.entries[0];
        if (!first) continue;
        marks.push({ stream, from: first.seq, through: page.through });
        const st = await options.inbox.stream(stream);
        const lines = page.entries.map(entryLine);
        if (page.remaining > 0) lines.push(say.moreUnread(page.remaining));
        const note = hasAgents(page.entries, reader) ? say.fromAgents() : "";
        if (note) lines.push(note);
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
        const more = await options.carry?.(page.entries, scope.conversation);
        for (const [j, c] of (more ?? []).entries())
          blocks.push({
            id: `${id}.with.${i}.${j}`,
            source: id,
            delivery: "once",
            key: `${id}.with:${c.key}`,
            text: c.text,
            whole: true,
            priority: 10,
            attrs: { stream },
          });
      }
      shown.set(scope.conversation, marks);
      const items = (await options.inbox.list(reader)).filter(
        (it) => !focus.includes(it.stream),
      );
      if (items.length > 0) {
        const max = options.lines ?? inboxDefaults.inboxSource.lines;
        const lines = items.slice(0, max).map((it) => itemLine(it, scope.now));
        if (items.length > max) lines.push(say.moreItems(items.length - max));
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
      return marks.map((m) => ({
        stream: m.stream,
        from: m.from,
        to: m.through,
      }));
    },
  };
}
