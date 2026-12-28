/**
 * One reader's streams as a `ConversationArchive` (`@rien7/agent/context`),
 * so recall (search, read around) and ref resolution work over the record
 * itself: a stream is a conversation, an entry a message (ref
 * `inbox:entry/<id>`), edits folded in.
 */

import type {
  ConversationArchive,
  ConversationMessage,
} from "@rien7/agent-context/sources";
import type { Inbox } from "./inbox.ts";
import type { ViewEntry } from "./project.ts";

const ENTRY = "inbox:entry/";
const PAGE = 500;

const message = (e: ViewEntry): ConversationMessage => ({
  id: e.id,
  ref: e.ref,
  from: e.author.kind,
  at: e.at,
  text: e.kind === "event" ? `[event] ${e.text}` : e.text,
});

export function inboxArchive(
  inbox: Inbox,
  options: { reader: string; streams: () => Promise<readonly string[]> },
): ConversationArchive {
  const mine = async (stream: string) => {
    const st = await inbox.stream(stream);
    return st?.members.some((m) => m.id === options.reader) ? st : null;
  };
  return {
    async versions() {
      const out = new Map<string, number>();
      for (const id of await options.streams()) {
        const st = await mine(id);
        if (st) out.set(id, st.seq);
      }
      return out;
    },
    async messages(stream) {
      if (!(await mine(stream))) return [];
      const out: ConversationMessage[] = [];
      let after = 0;
      for (;;) {
        const page = await inbox.history(stream, { after, limit: PAGE });
        out.push(
          ...page
            .filter(
              (e) =>
                e.kind !== "edit" &&
                e.kind !== "retract" &&
                !e.retracted &&
                !e.wiped,
            )
            .map(message),
        );
        const last = page.at(-1)?.seq;
        if (last === undefined || page.length < PAGE) break;
        after = last;
      }
      return out;
    },
    async get(ref) {
      if (!ref.startsWith(ENTRY)) return null;
      const e = await inbox.get(ref.slice(ENTRY.length));
      if (!e || e.retracted || e.wiped || !(await mine(e.stream))) return null;
      return { ...message(e), conversation: e.stream };
    },
  };
}
