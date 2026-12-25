/**
 * The inbox as tools (`@rien7/agent-tools`), scope `{ reader, stream?, turn? }`:
 * the binding says who is reading and which stream the turn is about.
 *
 * - `inbox_check`: what needs attention, in order; lists, reads nothing.
 * - `inbox_read`: one page of a stream after what was read; moves the position.
 * - `message_post`: say something in a stream. `held` when others spoke
 *   since what the reader saw: the newer entries come with the error, and
 *   the text is kept as a proposal to resend unchanged.
 * - `inbox_done`: mark a stream done (and read).
 *
 * A post with a turn gets a key from the turn, stream and text, so a
 * repeated call writes once.
 */

import {
  defineTool,
  fail,
  ok,
  s,
  type Tool,
  type ToolResult,
} from "@rien7/agent-tools";
import { type Inbox, InboxError, type InboxItem, type Page } from "./inbox.ts";
import type { ViewEntry } from "./project.ts";

export interface InboxScope {
  reader: string;
  /** The stream the turn is about: the default target. */
  stream?: string;
  turn?: string;
}

export type InboxTool = Tool<InboxScope>;

export interface InboxToolsOptions {
  /** Tool name prefix; default none. */
  prefix?: string;
  /** Characters per read page; default 8000. */
  pageChars?: number;
}

const STREAM_PREFIX = "inbox:stream/";

const streamOf = (target: string | undefined, scope: InboxScope) => {
  const t = target?.trim();
  if (t) return t.startsWith(STREAM_PREFIX) ? t.slice(STREAM_PREFIX.length) : t;
  return scope.stream;
};

const noTarget = () =>
  fail("invalid_input", "no target: pass a stream ref", {
    issues: [{ path: "target", message: "required here" }],
  });

function denied(e: unknown): ToolResult {
  if (e instanceof InboxError) {
    if (e.code === "not_member") return fail("denied", e.message);
    if (e.code === "not_found") return fail("not_found", e.message);
    if (e.code === "conflict") return fail("conflict", e.message);
    return fail("invalid_input", e.message);
  }
  throw e;
}

export function entryLine(e: ViewEntry): string {
  const who = `${e.author.name ?? e.author.id}${e.author.kind === "agent" ? " (agent)" : ""}`;
  const marks = [
    e.edited ? "edited" : "",
    e.retracted ? "retracted" : "",
    e.cut ? `cut; whole at ${e.ref}` : "",
    e.replyTo !== undefined ? `reply to #${e.replyTo}` : "",
    e.kind === "edit" && e.target !== undefined ? `edits #${e.target}` : "",
    e.kind === "retract" && e.target !== undefined
      ? `retracts #${e.target}`
      : "",
  ].filter(Boolean);
  const files = e.attachments?.length
    ? ` [files: ${e.attachments.map((a) => a.name).join(", ")}]`
    : "";
  return `#${e.seq} ${e.at} ${who}${e.kind === "event" ? " [event]" : ""}${marks.length ? ` (${marks.join("; ")})` : ""} id=${e.id}: ${e.text}${files}`;
}

export function itemLine(it: InboxItem, now: string): string {
  const wait =
    it.waiting > 0 && it.waitingSince
      ? ` · waiting ${duration(Date.parse(now) - Date.parse(it.waitingSince))}`
      : "";
  const latest = it.latest
    ? ` · latest ${it.latest.author.name ?? it.latest.author.id}: "${it.latest.text}" (preview, not read)`
    : "";
  const state = it.unread > 0 ? `${it.unread} unread` : "not done";
  return `${it.ref} [${it.kind}${it.title ? `: ${it.title}` : ""}] ${state}${it.mentionsYou ? " · mentions you" : ""}${wait}${latest}`;
}

function duration(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d`;
}

function pageText(p: Page): string {
  const lines = p.entries.map(entryLine);
  if (lines.length === 0) lines.push("Nothing unread.");
  if (p.remaining > 0)
    lines.push(`${p.remaining} more unread: read again for the next page.`);
  return lines.join("\n");
}

/** A stable short hash (for idempotency keys). */
export function hashKey(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 =
    Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
    Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 =
    Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
    Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

export function inboxTools(
  inbox: Inbox,
  options: InboxToolsOptions = {},
): InboxTool[] {
  const p = options.prefix ?? "";
  const pageChars = options.pageChars ?? 8000;
  const proposals = new Map<
    string,
    { stream: string; reader: string; text: string; replyTo?: number }
  >();
  const now = () => new Date().toISOString();

  return [
    defineTool({
      name: `${p}inbox_check`,
      description:
        "List what needs your attention: streams with unread entries (and ones not yet marked done), those waiting on you first, longest wait first. Lists only: nothing is read. Previews are not reads; read a stream before acting on it.",
      input: s.object({}),
      effect: "read",
      idempotent: true,
      run: async (_input, ctx) => {
        const items = await inbox.list(ctx.scope.reader);
        const at = now();
        const lines = items.map((it) => itemLine(it, at));
        const text = lines.length
          ? `${lines.join("\n")}\nNext: read the first with inbox_read.`
          : "Inbox: nothing unread.";
        return ok(items, text);
      },
    }),
    defineTool({
      name: `${p}inbox_read`,
      description:
        "Read one page of a stream, oldest unread first; what is shown counts as read. Default target: the stream this turn is about. Entries carry ids: an id already handled needs nothing more, even when shown again.",
      input: s.object({
        target: s
          .string()
          .describe("A stream ref (inbox:stream/<id>).")
          .optional(),
        limit: s.integer({ min: 1, max: 50 }).optional(),
      }),
      effect: "write",
      run: async (input, ctx) => {
        const stream = streamOf(input.target, ctx.scope);
        if (!stream) return noTarget();
        try {
          const page = await inbox.read(ctx.scope.reader, stream, {
            maxChars: pageChars,
            ...(input.limit === undefined ? {} : { limit: input.limit }),
          });
          return ok(page, pageText(page));
        } catch (e) {
          return denied(e);
        }
      },
    }),
    defineTool({
      name: `${p}message_post`,
      description:
        "Say something in a stream. When others spoke after what you last read, nothing is sent: the error is `held` and carries their entries. Then decide: resend the proposal unchanged (`resend`), post a new text, or say nothing. Default target: the stream this turn is about.",
      input: s.object({
        text: s.string().describe("What to say.").optional(),
        target: s
          .string()
          .describe("A stream ref (inbox:stream/<id>).")
          .optional(),
        replyTo: s
          .integer({ min: 1 })
          .describe("The #seq this answers.")
          .optional(),
        resend: s
          .string()
          .describe("A held proposal's id: send it as it was.")
          .optional(),
      }),
      effect: "write",
      external: true,
      run: async (input, ctx) => {
        const reader = ctx.scope.reader;
        const proposal =
          input.resend === undefined ? undefined : proposals.get(input.resend);
        if (
          input.resend !== undefined &&
          (!proposal || proposal.reader !== reader)
        )
          return fail("not_found", "no such proposal", { retry: "fix_input" });
        const stream = proposal?.stream ?? streamOf(input.target, ctx.scope);
        if (!stream) return noTarget();
        const text = (proposal?.text ?? input.text ?? "").trim();
        if (!text)
          return fail("invalid_input", "text is empty", {
            issues: [{ path: "text", message: "required" }],
          });
        const replyTo = proposal?.replyTo ?? input.replyTo;
        const key =
          ctx.scope.turn === undefined
            ? undefined
            : hashKey(`${ctx.scope.turn}\u0000${stream}\u0000${text}`);
        try {
          const r = await inbox.append(stream, {
            author: reader,
            body: { text },
            ...(replyTo === undefined ? {} : { replyTo }),
            ...(key === undefined ? {} : { key }),
          });
          if (r.status === "held") {
            const id = `p${hashKey(`${reader}\u0000${stream}\u0000${text}\u0000${proposals.size}`)}`;
            proposals.set(id, {
              stream,
              reader,
              text,
              ...(replyTo === undefined ? {} : { replyTo }),
            });
            if (proposals.size > 200)
              proposals.delete(proposals.keys().next().value as string);
            return fail(
              "held",
              "others spoke after what you read; nothing was sent",
              {
                retry: "fix_input",
                details: {
                  proposal: id,
                  entries: r.entries.map(entryLine),
                },
              },
            );
          }
          if (input.resend !== undefined) proposals.delete(input.resend);
          return ok(
            {
              seq: r.entry.seq,
              id: r.entry.id,
              duplicate: r.status === "duplicate",
            },
            `Posted #${r.entry.seq}.`,
          );
        } catch (e) {
          return denied(e);
        }
      },
    }),
    defineTool({
      name: `${p}inbox_done`,
      description:
        "Mark a stream done: read up to its last entry, and out of the inbox until something new arrives.",
      input: s.object({
        target: s
          .string()
          .describe("A stream ref (inbox:stream/<id>).")
          .optional(),
      }),
      effect: "write",
      idempotent: true,
      run: async (input, ctx) => {
        const stream = streamOf(input.target, ctx.scope);
        if (!stream) return noTarget();
        try {
          await inbox.done(ctx.scope.reader, stream);
          return ok({ stream }, "Done.");
        } catch (e) {
          return denied(e);
        }
      },
    }),
  ];
}
