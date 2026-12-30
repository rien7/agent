/**
 * Writing into a stream as a system member (a clock, a job runner): the
 * member joins the stream first if it is not in it. Such an entry wakes the
 * agent like any other: one way in, unless it says how it wakes (`wake`).
 */

import type {
  Entry,
  EntryBody,
  EntryKind,
  EntryWake,
  Inbox,
  Member,
} from "@rien7/agent-inbox";

export async function postAs(
  inbox: Inbox,
  stream: string,
  member: Member,
  body: EntryBody,
  key?: string,
  extra: {
    kind?: EntryKind;
    replyTo?: number;
    target?: number;
    mentions?: string[];
    /** How it wakes its reader, when not by who wrote it (`Entry.wake`). */
    wake?: EntryWake;
  } = {},
): Promise<Entry | null> {
  const st = await inbox.stream(stream);
  if (!st) return null;
  if (!st.members.some((m) => m.id === member.id))
    await inbox.saveStream({ ...st, members: [...st.members, member] });
  const r = await inbox.append(
    stream,
    { author: member.id, body, ...(key ? { key } : {}), ...extra },
    { basis: null },
  );
  return r.status === "held" ? null : r.entry;
}
