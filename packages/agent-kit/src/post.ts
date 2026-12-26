/**
 * Writing into a stream as a system member (a clock, a job runner): the
 * member joins the stream first if it is not in it. Such an entry wakes the
 * agent like any other: one way in.
 */

import type { EntryBody, Inbox, Member } from "@rien7/agent-inbox";

export async function postAs(
  inbox: Inbox,
  stream: string,
  member: Member,
  body: EntryBody,
  key?: string,
): Promise<boolean> {
  const st = await inbox.stream(stream);
  if (!st) return false;
  if (!st.members.some((m) => m.id === member.id))
    await inbox.saveStream({ ...st, members: [...st.members, member] });
  await inbox.append(
    stream,
    { author: member.id, body, ...(key ? { key } : {}) },
    { basis: null },
  );
  return true;
}
