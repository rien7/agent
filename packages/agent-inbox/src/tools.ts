/**
 * The inbox as tools (`@rien7/agent/tools`), scope `{ reader, stream?, turn?, run? }`:
 * the binding says who is reading and which stream the turn is about.
 *
 * - `inbox_check`: what needs attention, in order; lists, reads nothing.
 * - `inbox_read`: one page of a stream after what was read; moves the position.
 *   With `before`, a page of history going back instead; moves nothing.
 * - `message_post`: say something in a stream. `held` when others spoke
 *   since what the reader saw: the newer entries come with the error, and
 *   the text is kept as a proposal to resend unchanged.
 * - `inbox_done`: mark a stream done (and read).
 * - `attachment_open` (with `files.open`): an entry's attachment as a file
 *   the agent can read.
 *
 * Files are the host's: `files.attach` turns what the agent names (a path
 * it wrote, a URL) into an attachment it may send, or refuses it;
 * `files.open` brings an attachment to a local path. Without them,
 * `message_post` takes no files and `attachment_open` is not offered. Both
 * are told what the call is for (`FileUse`), for a host that allows one
 * stream, or one run of an agent, other files than the next.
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
import { inboxDefaults } from "./defaults.ts";
import {
  type EarlierPage,
  type Inbox,
  InboxError,
  type InboxItem,
  type Page,
} from "./inbox.ts";
import type { Carry, ViewEntry } from "./project.ts";
import { type Attachment, type Entry, ref } from "./types.ts";

export interface InboxScope {
  reader: string;
  /** The stream the turn is about: the default target. */
  stream?: string;
  turn?: string;
  /** The run of the reader's it is; absent: its main or only one. */
  run?: string;
}

export type InboxTool = Tool<InboxScope>;

/** What a file is wanted for. */
export interface FileUse {
  /** The inbox as the caller has it: a run other than the main one has only its own streams there. */
  inbox: Inbox;
  /** To send: the stream it is posted to. To open: the one its entry is in. */
  stream: string;
  /** To open: the entry it is attached to. */
  seq?: number;
  /** The run that asks (`InboxScope.run`). */
  run?: string;
}

/** Where files come from and go: the host's (see the header). */
export interface InboxFiles {
  /** What the agent names to send, as an attachment; null: not sendable (outside what it may send, missing). */
  attach?(
    file: string,
    reader: string,
    use: FileUse,
  ): Promise<Attachment | null>;
  /** An attachment as a local path the agent can read; null: not available. */
  open?(
    attachment: Attachment,
    reader: string,
    use: FileUse,
  ): Promise<string | null>;
}

/**
 * The newest attachment `is` holds for among those in the reader's streams,
 * as `inbox` has them; null: none. With `FileUse.inbox`, an `attach` can so
 * let a run send on what is in its own streams and nothing else.
 *
 * It looks at the newest `entries` of each stream (default:
 * inboxDefaults.findAttachment.entries). `is` is asked for every attachment
 * there, so it only compares: no IO, and not `open`, which may fetch.
 */
export async function findAttachment(
  inbox: Inbox,
  reader: string,
  is: (attachment: Attachment) => boolean,
  options: { entries?: number } = {},
): Promise<Attachment | null> {
  const limit = options.entries ?? inboxDefaults.findAttachment.entries;
  let found: { at: string; attachment: Attachment } | null = null;
  for (const st of await inbox.streams(reader)) {
    const newest = await inbox.history(st.id, { before: st.seq + 1, limit });
    for (const e of newest.reverse()) {
      const attachment = e.attachments?.find(is);
      if (!attachment) continue;
      if (!found || e.at > found.at) found = { at: e.at, attachment };
      break;
    }
  }
  return found?.attachment ?? null;
}

/** An entry a post answers, as seen in its stream. */
export type Answered = ViewEntry & { stream: string };

export interface InboxToolsOptions {
  /** Tool name prefix. Default: inboxDefaults.inboxTools.prefix (none). */
  prefix?: string;
  /** Characters per read page. Default: inboxDefaults.inboxTools.pageChars. */
  pageChars?: number;
  files?: InboxFiles;
  /** What a page with other agents' messages is followed by (`fromAgents`). Default: `inboxText(prefix)`. */
  text?: InboxText;
  /** What goes with the unread entries a read gives (not with history paged back to). */
  carry?: Carry;
  /**
   * A post said which entries of other streams it answers (`answers`; the
   * entry keeps them as `data.answers`). What follows from that is the
   * host's: `settleAnswered` marks them done. Default: nothing.
   */
  answered?: (
    post: Entry,
    answers: readonly Answered[],
  ) => Promise<void> | void;
}

/** For `InboxToolsOptions.answered`: the streams the answered entries are in are done up to them, for the post's author. */
export const settleAnswered =
  (inbox: Pick<Inbox, "done">) =>
  async (post: Entry, answers: readonly Answered[]): Promise<void> => {
    const last = new Map<string, number>();
    for (const e of answers)
      last.set(e.stream, Math.max(e.seq, last.get(e.stream) ?? 0));
    for (const [stream, through] of last)
      await inbox.done(post.author.id, stream, {
        through,
        answer: ref.entry(post.id),
      });
  };

const STREAM_PREFIX = "inbox:stream/";

/** The tool names under a prefix. */
export function inboxToolNames(
  prefix: string = inboxDefaults.inboxTools.prefix,
) {
  return {
    check: `${prefix}inbox_check`,
    read: `${prefix}inbox_read`,
    post: `${prefix}message_post`,
    done: `${prefix}inbox_done`,
    open: `${prefix}attachment_open`,
  };
}

/** What hosts tell the agent about the inbox, naming the tools as `inboxTools({ prefix })` does. */
export interface InboxText {
  /** A turn about these streams (their new entries are in its context). */
  turn(streams: readonly string[]): string;
  /** A turn ended without answering these streams. */
  reminder(streams: readonly string[]): string;
  /** New entries arrived during a turn: one line per stream. */
  notice(lines: readonly string[]): string;
  /** More unread in a stream shown in the context. */
  moreUnread(n: number): string;
  /** More inbox items than shown. */
  moreItems(n: number): string;
  /** Earlier entries before a page shown going back. */
  moreEarlier(n: number, from: number): string;
  /** After entries that hold other agents' messages (marked as such): what is expected of the reader. Empty: nothing is said. */
  fromAgents(): string;
  /** A chat's new messages as a turn's own text: one per line, with the time, attachments named; a non-person author is named, an agent marked. */
  chat(entries: readonly ViewEntry[]): string;
  /** Once per session, for streams whose messages are the turn's own text (`inline`): how they are answered. Empty: nothing is said. */
  inline(streams: readonly string[]): string;
  /** After a chat's messages as a turn's own text (or steered into one): how they are answered, in a line. Empty: nothing is said. */
  answer(): string;
  /** Why a screen woke the reader for a stream, as it said, the newest last. Absent from a host's own words: the default's. */
  woken?(stream: string, why: readonly string[]): string;
  /** Entries a screen let pass without the reader (marked read for it), with the last few of them. */
  screened(
    stream: string,
    s: { from: number; to: number; count: number },
    last: readonly ViewEntry[],
  ): string;
  /** What the reader wrote in a stream from another conversation of its own, which this one does not have: one line per entry. */
  elsewhere(stream: string, lines: readonly string[]): string;
}

export function inboxText(
  prefix: string = inboxDefaults.inboxTools.prefix,
): InboxText {
  const t = inboxToolNames(prefix);
  const refs = (streams: readonly string[]) =>
    streams.map((x) => `${STREAM_PREFIX}${x}`).join(", ");
  return {
    turn: (streams) =>
      streams.length > 0
        ? `${streams.length} stream(s) need attention: ${refs(streams)}. Their new entries are in the context; read more with ${t.read}, reply with ${t.post}, mark a stream done with ${t.done}.`
        : `Check the inbox with ${t.check}.`,
    reminder: (streams) =>
      `The turn ended without a reply in ${refs(streams)}, where entries wait on you. Reply with ${t.post}, or mark the stream done with ${t.done} when no reply is needed.`,
    notice: (lines) =>
      `New in the inbox (read with ${t.read}):\n${lines.join("\n")}`,
    moreUnread: (n) => `${n} more unread: read them with ${t.read}.`,
    moreItems: (n) => `${n} more: ${t.check} lists them all.`,
    moreEarlier: (n, from) =>
      `${n} earlier: ${t.read} with before=${from} pages back.`,
    woken: (stream, why) =>
      `${STREAM_PREFIX}${stream} was put to a screen, which woke you for it: ${why.join("; ")}`,
    screened: (stream, s, last) =>
      [
        `${s.count} entries up to #${s.to} in ${STREAM_PREFIX}${stream} were screened as not needing you and marked read; ${t.read} with before=${s.to + 1} pages back through them.`,
        ...(last.length ? ["The last of them:", ...last.map(entryLine)] : []),
      ].join("\n"),
    elsewhere: (stream, lines) =>
      `You wrote this in ${STREAM_PREFIX}${stream} from another conversation of yours; the people there have read it as yours:\n${lines.join("\n")}`,
    inline: (streams) =>
      `Messages in ${refs(streams)} come to you as your turn's own text. Your own output text reaches nobody there: they read only what you send with ${t.post}, one call per message. When no reply is needed, mark the stream done with ${t.done}.`,
    answer: () => `(Reply with ${t.post}: your output text reaches nobody.)`,
    fromAgents: () =>
      `Messages marked as an agent's are from other agents. Replying to them is optional: reply only when you have something to add. When you have not, ${t.done} is enough, or nothing at all.`,
    chat: (entries) =>
      entries
        .map((e) => {
          const files = e.attachments?.length
            ? ` [${e.attachments.map((a) => oneLine(a.name)).join(", ")}]`
            : "";
          const mark = e.edited
            ? " (edited)"
            : e.retracted
              ? " (retracted)"
              : "";
          const gone = e.wiped ? " (no longer kept)" : "";
          const who = [
            e.author.kind === "person" ? "" : authorName(e.author),
            e.author.kind === "agent" ? "agent" : "",
            viaText(e.via),
          ].filter(Boolean);
          return `[${e.at}]${who.length ? ` (${who.join(", ")})` : ""}${mark}${gone} ${entryText(e.text)}${files}`.trimEnd();
        })
        .join("\n"),
  };
}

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
    if (e.code === "not_member" || e.code === "denied")
      return fail("denied", e.message);
    if (e.code === "not_found") return fail("not_found", e.message);
    if (e.code === "conflict") return fail("conflict", e.message);
    return fail("invalid_input", e.message);
  }
  throw e;
}

const BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/;

/**
 * An entry's text as the rest of its line: every line after the first is
 * indented (`indent`, default two spaces), blank lines stay blank. A line
 * at the margin is then always the start of an entry, so text cannot pass
 * for another entry, author or time.
 */
export function entryText(text: string, indent = "  "): string {
  const [first = "", ...rest] = text.split(BREAK);
  return [first, ...rest.map((l) => (l.trim() === "" ? "" : indent + l))].join(
    "\n",
  );
}

/** Text that must stay on one line (a name, a title, a preview): every run of whitespace, line breaks included, becomes one space. */
export function oneLine(text: string): string {
  return text.replace(/[\s\u0085\u2028\u2029]+/gu, " ").trim();
}

const authorName = (a: ViewEntry["author"]) => oneLine(a.name ?? a.id);
const viaText = (via: string | undefined) =>
  via === undefined ? "" : `via ${oneLine(via)}`;

/** Who wrote an entry, and through which bridge: `Ann via telegram`. */
export const writer = (e: Pick<ViewEntry, "author" | "via">): string =>
  [
    authorName(e.author),
    e.author.kind === "agent" ? "(agent)" : "",
    viaText(e.via),
  ]
    .filter(Boolean)
    .join(" ");

/** Whether some of these are messages by agents other than the reader. */
export const hasAgents = (
  entries: readonly ViewEntry[],
  reader: string,
): boolean =>
  entries.some(
    (e) =>
      e.kind === "message" &&
      e.author.kind === "agent" &&
      e.author.id !== reader,
  );

export function entryLine(e: ViewEntry): string {
  const marks = [
    e.edited ? "edited" : "",
    e.retracted ? "retracted" : "",
    e.wiped ? "no longer kept" : "",
    e.cut ? `cut; whole at ${e.ref}` : "",
    e.replyTo !== undefined ? `reply to #${e.replyTo}` : "",
    e.kind === "edit" && e.target !== undefined ? `edits #${e.target}` : "",
    e.kind === "retract" && e.target !== undefined
      ? `retracts #${e.target}`
      : "",
  ].filter(Boolean);
  const files = e.attachments?.length
    ? ` [files: ${e.attachments.map((a) => oneLine(a.name)).join(", ")}]`
    : "";
  return `#${e.seq} ${e.at} ${writer(e)}${e.kind === "event" ? " [event]" : ""}${marks.length ? ` (${marks.join("; ")})` : ""} id=${e.id}: ${entryText(e.text)}${files}`;
}

export function itemLine(it: InboxItem, now: string): string {
  const wait =
    it.waiting > 0 && it.waitingSince
      ? ` · waiting ${duration(Date.parse(now) - Date.parse(it.waitingSince))}`
      : "";
  const latest = it.latest
    ? ` · latest ${[authorName(it.latest.author), viaText(it.latest.via)].filter(Boolean).join(" ")}: "${oneLine(it.latest.text)}" (preview, not read)`
    : "";
  const state =
    it.unread > 0
      ? `${it.unread} unread`
      : it.waiting > 0
        ? "read, not answered"
        : "not done";
  return `${it.ref} [${oneLine(it.kind)}${it.title ? `: ${oneLine(it.title)}` : ""}] ${state}${it.mentionsYou ? " · mentions you" : ""}${wait}${latest}`;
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

function earlierText(p: EarlierPage): string {
  const lines = p.entries.map(entryLine);
  if (lines.length === 0) lines.push("Nothing earlier.");
  if (p.more > 0 && p.entries.length > 0)
    lines.unshift(
      `${p.more} earlier: read with before=${p.from} for the page before.`,
    );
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
  const names = inboxToolNames(options.prefix);
  const pageChars = options.pageChars ?? inboxDefaults.inboxTools.pageChars;
  const files = options.files;
  const say = options.text ?? inboxText(options.prefix);
  const proposals = new Map<
    string,
    {
      stream: string;
      reader: string;
      text: string;
      replyTo?: number;
      attachments?: Attachment[];
      answers?: Answered[];
    }
  >();
  const now = () => new Date().toISOString();

  return [
    defineTool({
      name: names.check,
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
      name: names.read,
      description:
        "Read one page of a stream, oldest unread first; what is shown counts as read. With `before`, page back through what came before that #seq instead (already read; nothing is marked). Default target: the stream this turn is about. Entries carry ids: an id already handled needs nothing more, even when shown again.",
      input: s.object({
        target: s
          .string()
          .describe("A stream ref (inbox:stream/<id>).")
          .optional(),
        limit: s.integer({ min: 1, max: 50 }).optional(),
        before: s
          .integer({ min: 1 })
          .describe("Show the entries before this #seq, newest that fit.")
          .optional(),
      }),
      effect: "write",
      // Each read moves on: the same input reads the next page.
      callKey: false,
      // A page has its own bound; what goes with it must not lose the page.
      ...(options.carry
        ? { maxChars: inboxDefaults.inboxTools.carryChars }
        : {}),
      run: async (input, ctx) => {
        const stream = streamOf(input.target, ctx.scope);
        if (!stream) return noTarget();
        try {
          if (input.before !== undefined) {
            const back = await inbox.earlier(ctx.scope.reader, stream, {
              before: input.before,
              maxChars: pageChars,
              ...(input.limit === undefined ? {} : { limit: input.limit }),
            });
            return ok(back, earlierText(back));
          }
          const page = await inbox.read(ctx.scope.reader, stream, {
            maxChars: pageChars,
            ...(input.limit === undefined ? {} : { limit: input.limit }),
          });
          const note = hasAgents(page.entries, ctx.scope.reader)
            ? say.fromAgents()
            : "";
          const more = (await options.carry?.(page.entries)) ?? [];
          return ok(
            page,
            [
              pageText(page) + (note ? `\n${note}` : ""),
              ...more.map((c) => c.text),
            ].join("\n\n"),
          );
        } catch (e) {
          return denied(e);
        }
      },
    }),
    defineTool({
      name: names.post,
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
        answers: s
          .array(s.string(), { max: 20 })
          .describe(
            "Entries of other streams this answers (inbox:entry/<id>), so they no longer wait on you.",
          )
          .optional(),
        ...(files?.attach
          ? {
              files: s
                .array(s.string(), { max: 10 })
                .describe("Files to send with it: paths you wrote, or URLs.")
                .optional(),
            }
          : {}),
      }),
      effect: "write",
      external: true,
      // The append is keyed by turn, stream and text, and atomic: done again, it returns the entry.
      callKey: false,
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
        let attachments = proposal?.attachments;
        const named = (input as { files?: string[] }).files ?? [];
        if (!proposal && named.length > 0 && files?.attach) {
          attachments = [];
          for (const [i, f] of named.entries()) {
            const a = await files.attach(f, reader, {
              inbox,
              stream,
              ...(ctx.scope.run === undefined ? {} : { run: ctx.scope.run }),
            });
            if (!a)
              return fail("invalid_input", `cannot send ${f}`, {
                issues: [{ path: `files.${i}`, message: "not sendable" }],
              });
            attachments.push(a);
          }
        }
        if (!text && !attachments?.length)
          return fail("invalid_input", "text is empty", {
            issues: [{ path: "text", message: "required" }],
          });
        const replyTo = proposal?.replyTo ?? input.replyTo;
        const answers: Answered[] = proposal?.answers ?? [];
        if (!proposal)
          for (const [i, at] of (input.answers ?? []).entries()) {
            const e = await answerable(inbox, reader, at);
            if (!e)
              return fail("invalid_input", `no entry ${at}`, {
                issues: [{ path: `answers.${i}`, message: "not found" }],
              });
            answers.push(e);
          }
        const key =
          ctx.scope.turn === undefined
            ? undefined
            : hashKey(
                `${ctx.scope.turn}\u0000${stream}\u0000${text}${(attachments ?? []).map((a) => `\u0000${a.uri}`).join("")}`,
              );
        try {
          const r = await inbox.append(stream, {
            author: reader,
            body: {
              text,
              ...(attachments?.length ? { attachments } : {}),
              ...(answers.length
                ? { data: { answers: answers.map((e) => ref.entry(e.id)) } }
                : {}),
            },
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
              ...(attachments?.length ? { attachments } : {}),
              ...(answers.length ? { answers } : {}),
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
          if (answers.length > 0) await options.answered?.(r.entry, answers);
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
      name: names.done,
      description:
        "Mark a stream done: read, nothing in it waiting on you, and out of the inbox until something new arrives. Default: up to its last entry; `through` stops at an earlier one.",
      input: s.object({
        target: s
          .string()
          .describe("A stream ref (inbox:stream/<id>).")
          .optional(),
        through: s
          .integer({ min: 1 })
          .describe("Done up to this #seq; later entries keep waiting.")
          .optional(),
        reason: s
          .enum(["no_reply", "answered"])
          .describe("no_reply: nothing to say; answered: it was answered.")
          .optional(),
        answer: s
          .string()
          .describe(
            "The entry that answered it, in any stream (inbox:entry/<id>).",
          )
          .optional(),
      }),
      effect: "write",
      idempotent: true,
      run: async (input, ctx) => {
        const stream = streamOf(input.target, ctx.scope);
        if (!stream) return noTarget();
        try {
          await inbox.done(ctx.scope.reader, stream, {
            ...(input.through === undefined ? {} : { through: input.through }),
            ...(input.reason === undefined ? {} : { reason: input.reason }),
            ...(input.answer === undefined ? {} : { answer: input.answer }),
          });
          return ok({ stream }, "Done.");
        } catch (e) {
          return denied(e);
        }
      },
    }),
    ...(files?.open ? [openTool(inbox, names.open, files.open)] : []),
  ];
}

/** An entry by its ref, as the reader may name it: in a stream it is in. */
async function answerable(
  inbox: Inbox,
  reader: string,
  at: string,
): Promise<Answered | null> {
  const id = at.trim();
  const prefix = ref.entry("");
  const e = await inbox.get(
    id.startsWith(prefix) ? id.slice(prefix.length) : id,
  );
  const st = e && (await inbox.stream(e.stream));
  return e && st?.members.some((m) => m.id === reader) ? e : null;
}

function openTool(
  inbox: Inbox,
  name: string,
  open: NonNullable<InboxFiles["open"]>,
): InboxTool {
  return defineTool({
    name,
    description:
      "Get an entry's attached file as a local path you can read. Default target: the stream this turn is about; without `name`, every file of the entry.",
    input: s.object({
      seq: s.integer({ min: 1 }).describe("The entry's #seq."),
      name: s.string().describe("The file's name, as listed.").optional(),
      target: s
        .string()
        .describe("A stream ref (inbox:stream/<id>).")
        .optional(),
    }),
    effect: "read",
    idempotent: true,
    run: async (input, ctx) => {
      const reader = ctx.scope.reader;
      const stream = streamOf(input.target, ctx.scope);
      if (!stream) return noTarget();
      const st = await inbox.stream(stream);
      if (!st) return fail("not_found", `no stream ${stream}`);
      if (!st.members.some((m) => m.id === reader))
        return fail("denied", "not a member of this stream");
      const [entry] = await inbox.history(stream, {
        after: input.seq - 1,
        limit: 1,
      });
      if (!entry || entry.seq !== input.seq)
        return fail("not_found", `no entry #${input.seq}`);
      const all = entry.attachments ?? [];
      const picked =
        input.name === undefined
          ? all
          : all.filter((a) => a.name === input.name);
      if (picked.length === 0)
        return fail(
          "not_found",
          input.name === undefined
            ? `#${input.seq} has no files`
            : `#${input.seq} has no file ${input.name}`,
          { retry: "fix_input" },
        );
      const out: { name: string; path: string | null }[] = [];
      const use: FileUse = {
        inbox,
        stream,
        seq: entry.seq,
        ...(ctx.scope.run === undefined ? {} : { run: ctx.scope.run }),
      };
      for (const a of picked)
        out.push({ name: a.name, path: await open(a, reader, use) });
      const lines = out.map((f) => `${f.name}: ${f.path ?? "not available"}`);
      if (out.every((f) => f.path === null))
        return fail("unavailable", lines.join("\n"));
      return ok(out, lines.join("\n"));
    },
  });
}
