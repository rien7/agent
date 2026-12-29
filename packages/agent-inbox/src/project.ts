/**
 * Entries as readers see them. Edits and retractions are entries of their
 * own; reading a span folds those whose target is in the span into it (the
 * text is the latest, marked edited or retracted), and keeps the others as
 * they are, so a reader who saw the original learns that it changed.
 *
 * Pure: no IO.
 */

import type { Attachment, Entry, EntryKind, Member } from "./types.ts";
import { ref } from "./types.ts";

export interface ViewEntry {
  seq: number;
  id: string;
  ref: string;
  author: Member;
  at: string;
  kind: EntryKind;
  text: string;
  /** The bridge it came in through; absent: written in the record. */
  via?: string;
  attachments?: Attachment[];
  refs?: string[];
  data?: Record<string, unknown>;
  mentions?: string[];
  replyTo?: number;
  /** `edit` / `retract` outside the span: the seq they change. */
  target?: number;
  /** The writer's idempotency key (unique per stream). */
  key?: string;
  edited?: true;
  retracted?: true;
  /** What it said is no longer kept (`Inbox.wipe`): the text is empty for that reason. */
  wiped?: true;
  /** The text was cut to fit; the whole is at `ref`. */
  cut?: true;
}

export function view(e: Entry): ViewEntry {
  const v: ViewEntry = {
    seq: e.seq,
    id: e.id,
    ref: ref.entry(e.id),
    author: e.author,
    at: e.at,
    kind: e.kind,
    text: e.body.text,
  };
  if (e.via !== undefined) v.via = e.via;
  if (e.body.attachments?.length) v.attachments = e.body.attachments;
  if (e.body.refs?.length) v.refs = e.body.refs;
  if (e.body.data) v.data = e.body.data;
  if (e.mentions?.length) v.mentions = e.mentions;
  if (e.replyTo !== undefined) v.replyTo = e.replyTo;
  if (e.target !== undefined) v.target = e.target;
  if (e.key !== undefined) v.key = e.key;
  if (e.wiped) v.wiped = true;
  return v;
}

/** Fold edits and retractions into their targets within `entries` (oldest first). */
export function project(entries: readonly Entry[]): ViewEntry[] {
  const out: ViewEntry[] = [];
  const at = new Map<number, ViewEntry>();
  for (const e of entries) {
    if ((e.kind === "edit" || e.kind === "retract") && e.target !== undefined) {
      const t = at.get(e.target);
      if (t) {
        if (e.kind === "edit") {
          t.text = e.body.text;
          t.edited = true;
          delete t.wiped;
          if (e.wiped) {
            // What it was before is not what it says now, and that is gone.
            t.wiped = true;
            delete t.attachments;
            delete t.refs;
            delete t.data;
          }
          if (e.body.attachments) t.attachments = e.body.attachments;
          if (e.body.data) t.data = e.body.data;
        } else {
          t.text = "";
          t.retracted = true;
          delete t.attachments;
          delete t.wiped;
        }
        continue;
      }
    }
    const v = view(e);
    out.push(v);
    at.set(e.seq, v);
  }
  return out;
}
