/**
 * What goes over the wire. Paths are under a base URL; every request has
 * `Authorization: Bearer <token>`, which says who the peer is; bodies are
 * JSON; fields not known are ignored.
 *
 * | Request | Answer |
 * | --- | --- |
 * | `GET /bridge` | `WireAbout`: who this is, its limits, what it can do |
 * | `POST /messages` (`WireSend`) | `{ externalId }` |
 * | `PATCH /messages/<id>` (`WireEdit`) | 204 |
 * | `DELETE /messages/<id>?chat=&thread=` | 204 |
 * | `POST /messages/<id>/read` (`BridgeTarget`) | 204: the peer read up to it |
 * | `POST /messages/<id>/answer` (`WireAnswer`) | `{ externalId }`: the peer chose an option of the ask it is |
 * | `POST /chats` (`WireOpen`) | `BridgeTarget` |
 * | `GET /events?after=<cursor>` | server-sent events, each a `WireEvent` |
 *
 * - **Ids.** A message's id is the key it was sent with, chosen by its
 *   sender and unique in the chat. So a send that is repeated is the same
 *   message, and each side can tell its own messages from the other's.
 * - **Cursor.** Messages, edits and retractions carry a cursor (the event's
 *   `id:`). `after` it, the stream goes on with what came next; without
 *   one, from the start. An `id:` alone moves the cursor past what was not
 *   for this peer. `read`, `status` and `activity` carry none: where
 *   everyone has read to and what is going on are said again at each
 *   connection, and status is live.
 * - **Edits** set what a message now says, so repeating one changes
 *   nothing. Only a message's sender's side edits it or takes it back.
 * - **Failures** are `{ error, message }`. 408, 425, 429 and 5xx may
 *   succeed later (`Retry-After` in seconds is honoured); others will not.
 *
 * Pure: no IO.
 */

import type { Attachment, AuthorKind, EntryBody } from "@rien7/agent-inbox";
import type {
  BridgeState,
  BridgeTarget,
  OutAction,
} from "@rien7/agent-inbox/bridges";

export interface WireAbout {
  protocol: 1;
  /** Who is on this side: authors with this id are them. */
  id: string;
  name?: string;
  kind: AuthorKind;
  limits: { maxChars: number; attachments: boolean };
  can: {
    edit: boolean;
    retract: boolean;
    read: boolean;
    open: boolean;
    events: boolean;
    /** It may say what goes on in the peer's chats (`activity` events). Absent: it does not. */
    activity?: boolean;
    /** Its asks come as data too (`WireAsk`), and are answered by option. Absent: as text only. */
    asks?: boolean;
  };
}

export interface WireAuthor {
  id: string;
  name?: string;
  kind: AuthorKind;
}

export interface WireSend extends BridgeTarget {
  /** The message's id from now on. */
  key: string;
  text: string;
  attachments?: Attachment[];
  actions?: OutAction[];
  /** The id of the message it answers. */
  replyTo?: string;
}

/** What the message now says. `actions` absent: as they were; `[]`: none. */
export interface WireEdit extends BridgeTarget {
  text: string;
  attachments?: Attachment[];
  actions?: OutAction[];
}

export interface WireOpen {
  /** With whom, as this side names them. */
  peer: string;
  title?: string;
}

/** Answers an ask by an option's id. It becomes a message of the peer's: the option's label, in reply to the ask. */
export interface WireAnswer extends BridgeTarget {
  /** The id of that message from now on; sent again, it is the same answer. */
  key: string;
  /** The option's id. */
  option: string;
}

/**
 * A question someone is to answer by choosing. The message's text says the
 * same, options included, for whoever does not read this.
 */
export interface WireAsk {
  /** What is asked, as that side names it: whether a tool call or a runtime's request may go ahead, a runtime's question, an agent's own, a question of a worker of its. */
  kind: string;
  title: string;
  /** The task it is asked for, where it is one's: as that side refers to it, and its title. */
  task?: { ref: string; title: string };
  options: {
    id: string;
    label: string;
    /** Choosing it grants beyond this once. */
    lasting?: true;
  }[];
  /** The option (its id) whoever asks would choose. It decides nothing. */
  recommended?: string;
  /** Free text answers it too: a message in reply to it. */
  text?: true;
  /** Who may answer, by member id there. Absent: the people of the chat. */
  who?: string[];
  /** Whether the peer that gets this may. */
  mayAnswer: boolean;
  /** It is over: answered, or nobody waits for it any more. Absent: open when this was sent. */
  done?: "answered" | "closed";
}

/**
 * What became of a message of the peer's that is still under way. `unread`:
 * the agent was not given it; `told`: nor that, but it was told in its turn
 * that there is more; `shown`: the turn there is now was begun with it;
 * `steered`: it was put into that turn while it ran. Once the turn is over
 * only `read` tells of it.
 */
export type WireMessageState = "unread" | "told" | "shown" | "steered";

/**
 * What an agent is doing about one chat: facts, each there only while it is
 * so. None of them: nothing. Times are ISO 8601, by that side's clock.
 */
export interface WireDoing {
  /** The turn it is in, if that is about this chat. */
  turn?: {
    /** Being sent to the runtime, running, being stopped, or over but for what follows from it. */
    state: "starting" | "active" | "stopping" | "ending";
    since?: string;
    /** Nothing was heard from the runtime for so long that the turn is being stopped. */
    stalled?: { quietMs: number };
  };
  /** Tool calls in flight in that turn, less those known to be made in another chat's scope. */
  calls?: {
    tool: string;
    /** The tool's own title. */
    title?: string;
    since?: string;
    /** A person is being asked about it since then. */
    asked?: string;
  }[];
  /** What the runtime waits for a person to answer in that turn. */
  approvals?: { id: string; kind: string; since?: string }[];
  /** What is unread here starts no turn now: the rule that holds it, and until when if time alone ends that. */
  held?: { by: string; until?: string };
  /** What goes on beside turns for this chat: its result comes here, or it was started from here. */
  work?: {
    id: string;
    /** What runs it; with `id` it names the work. */
    plugin: string;
    title?: string;
    /** Where it stands, in that plugin's words. */
    status?: string;
    /** The tool that began it. */
    tool?: string;
    /** The agent that does it, when another one does. */
    agent?: string;
    since?: string;
    /** The host there can cancel it. */
    cancellable?: true;
    /** It was told to stop and has not yet. */
    stopping?: true;
  }[];
  /** The peer's own messages that are under way, oldest first, by their ids. */
  messages?: { id: string; state: WireMessageState }[];
}

export type WireEvent =
  | ({
      type: "message";
      id: string;
      author: WireAuthor;
      at: string;
      text: string;
      attachments?: Attachment[];
      actions?: OutAction[];
      ask?: WireAsk;
      replyTo?: string;
    } & BridgeTarget)
  | ({
      type: "edit";
      /** The message it changes. */
      id: string;
      author: WireAuthor;
      at: string;
      text: string;
      attachments?: Attachment[];
      actions?: OutAction[];
      /** The ask as it is now. Absent: as it was. */
      ask?: WireAsk;
    } & BridgeTarget)
  | ({
      type: "retract";
      id: string;
      author: WireAuthor;
      at: string;
    } & BridgeTarget)
  | ({
      type: "read";
      /** Up to this message. */
      id: string;
      by: WireAuthor;
    } & BridgeTarget)
  | ({ type: "status"; state: BridgeState } & BridgeTarget)
  /** What `by` is doing about this chat now, all of it: it takes the place of what was said of `by` here before. */
  | ({ type: "activity"; by: WireAuthor } & WireDoing & BridgeTarget);

// ---------------------------------------------------------------- reading

/** What came over the wire is not what it should be. */
export class WireError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WireError";
  }
}

type Fields = Record<string, unknown>;

export function fields(v: unknown, what: string): Fields {
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw new WireError(`${what}: an object is needed`);
  return v as Fields;
}

/** A string field; `empty`: may be "". */
export function text(o: Fields, key: string, empty = false): string {
  const v = o[key];
  if (typeof v !== "string" || (!empty && v === ""))
    throw new WireError(`${key}: a string is needed`);
  return v;
}

export function optionalText(o: Fields, key: string): string | undefined {
  return o[key] === undefined || o[key] === null ? undefined : text(o, key);
}

export function oneOf<T extends string>(
  o: Fields,
  key: string,
  all: readonly T[],
): T {
  const v = o[key];
  if (!all.includes(v as T))
    throw new WireError(`${key}: one of ${all.join(", ")}`);
  return v as T;
}

const flag = (o: Fields, key: string) => o[key] === true;

function listOf<T>(
  o: Fields,
  key: string,
  read: (v: Fields) => T,
): T[] | undefined {
  const v = o[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw new WireError(`${key}: a list is needed`);
  return v.map((x) => read(fields(x, key)));
}

export function readTarget(o: Fields): BridgeTarget {
  const thread = optionalText(o, "thread");
  return {
    chat: text(o, "chat"),
    ...(thread === undefined ? {} : { thread }),
  };
}

const KINDS = ["person", "agent", "system"] as const;

function readAuthor(v: unknown, what: string): WireAuthor {
  const o = fields(v, what);
  const name = optionalText(o, "name");
  return {
    id: text(o, "id"),
    kind: oneOf(o, "kind", KINDS),
    ...(name === undefined ? {} : { name }),
  };
}

/** The text, attachments and actions of a message or an edit. */
export function readContent(o: Fields): {
  text: string;
  attachments?: Attachment[];
  actions?: OutAction[];
} {
  const attachments = listOf(o, "attachments", (a): Attachment => {
    const mediaType = optionalText(a, "mediaType");
    return {
      name: text(a, "name"),
      uri: text(a, "uri"),
      ...(mediaType === undefined ? {} : { mediaType }),
      ...(typeof a.size === "number" ? { size: a.size } : {}),
    };
  });
  const actions = listOf(o, "actions", (a) => ({
    id: text(a, "id"),
    label: text(a, "label"),
  }));
  return {
    text: text(o, "text", true),
    ...(attachments ? { attachments } : {}),
    ...(actions ? { actions } : {}),
  };
}

/**
 * The body of a message or an edit; its quick replies as `data.actions` and
 * its ask as `data.peerAsk`, for a host that shows them.
 */
export function bodyOf(said: {
  text: string;
  attachments?: Attachment[];
  actions?: OutAction[];
  ask?: WireAsk;
}): EntryBody {
  return {
    text: said.text,
    ...(said.attachments ? { attachments: said.attachments } : {}),
    ...(said.actions || said.ask
      ? {
          data: {
            ...(said.actions ? { actions: said.actions } : {}),
            ...(said.ask ? { peerAsk: said.ask } : {}),
          },
        }
      : {}),
  };
}

/**
 * The ask of a message. One that cannot be read (a later version's, say) is
 * left out and the message is kept: its text says the same.
 */
function askIn(v: unknown): { ask?: WireAsk } {
  if (v === undefined || v === null) return {};
  try {
    return { ask: readAsk(v) };
  } catch {
    return {};
  }
}

function readAsk(v: unknown): WireAsk {
  const o = fields(v, "ask");
  const options = (listOf(o, "options", (x) => x) ?? []).map((x) => ({
    id: text(x, "id"),
    label: text(x, "label"),
    ...(flag(x, "lasting") ? { lasting: true as const } : {}),
  }));
  const best = options.find((x) => x.id === o.recommended && !x.lasting);
  const of = o.task === undefined ? undefined : fields(o.task, "task");
  const task = of && { ref: text(of, "ref"), title: text(of, "title", true) };
  const who = o.who;
  if (
    who !== undefined &&
    !(Array.isArray(who) && who.every((x) => typeof x === "string"))
  )
    throw new WireError("who: a list of ids is needed");
  return {
    kind: text(o, "kind"),
    title: text(o, "title", true),
    ...(task ? { task } : {}),
    options,
    ...(best ? { recommended: best.id } : {}),
    ...(flag(o, "text") ? { text: true as const } : {}),
    ...(who === undefined ? {} : { who: who as string[] }),
    mayAnswer: flag(o, "mayAnswer"),
    ...(o.done === undefined
      ? {}
      : { done: oneOf(o, "done", ["answered", "closed"]) }),
  };
}

/** The optional string fields `keys` that are there. */
function texts<K extends string>(o: Fields, keys: readonly K[]) {
  const out: { [P in K]?: string } = {};
  for (const k of keys) {
    const v = optionalText(o, k);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function readDoing(o: Fields): WireDoing {
  const out: WireDoing = {};
  if (o.turn !== undefined) {
    const t = fields(o.turn, "turn");
    const quietMs =
      t.stalled === undefined
        ? undefined
        : fields(t.stalled, "stalled").quietMs;
    if (quietMs !== undefined && typeof quietMs !== "number")
      throw new WireError("quietMs: a number is needed");
    out.turn = {
      state: oneOf(t, "state", ["starting", "active", "stopping", "ending"]),
      ...texts(t, ["since"]),
      ...(quietMs === undefined ? {} : { stalled: { quietMs } }),
    };
  }
  if (o.held !== undefined) {
    const h = fields(o.held, "held");
    out.held = { by: text(h, "by"), ...texts(h, ["until"]) };
  }
  const calls = listOf(o, "calls", (c) => ({
    tool: text(c, "tool"),
    ...texts(c, ["title", "since", "asked"]),
  }));
  if (calls) out.calls = calls;
  const approvals = listOf(o, "approvals", (a) => ({
    id: text(a, "id"),
    kind: text(a, "kind"),
    ...texts(a, ["since"]),
  }));
  if (approvals) out.approvals = approvals;
  const work = listOf(o, "work", (w) => ({
    id: text(w, "id"),
    plugin: text(w, "plugin"),
    ...texts(w, ["title", "status", "tool", "agent", "since"]),
    ...(flag(w, "cancellable") ? { cancellable: true as const } : {}),
    ...(flag(w, "stopping") ? { stopping: true as const } : {}),
  }));
  if (work) out.work = work;
  const messages = listOf(o, "messages", (m) => ({
    id: text(m, "id"),
    state: oneOf(m, "state", ["unread", "told", "shown", "steered"]),
  }));
  if (messages) out.messages = messages;
  return out;
}

export function readAbout(v: unknown): WireAbout {
  const o = fields(v, "bridge");
  if (o.protocol !== 1)
    throw new WireError(`protocol ${String(o.protocol)} is not spoken here`);
  const limits = fields(o.limits, "limits");
  const can = fields(o.can, "can");
  const maxChars = limits.maxChars;
  if (typeof maxChars !== "number" || !(maxChars >= 1))
    throw new WireError("limits.maxChars: a positive number is needed");
  return {
    protocol: 1,
    ...readAuthor(o, "bridge"),
    limits: { maxChars, attachments: flag(limits, "attachments") },
    can: {
      edit: flag(can, "edit"),
      retract: flag(can, "retract"),
      read: flag(can, "read"),
      open: flag(can, "open"),
      events: flag(can, "events"),
      ...(flag(can, "activity") ? { activity: true } : {}),
      ...(flag(can, "asks") ? { asks: true } : {}),
    },
  };
}

/** An event; null: of a type not known here (a later version's). */
export function readEvent(v: unknown): WireEvent | null {
  const o = fields(v, "event");
  const target = readTarget(o);
  switch (o.type) {
    case "message": {
      const replyTo = optionalText(o, "replyTo");
      return {
        type: "message",
        ...target,
        id: text(o, "id"),
        author: readAuthor(o.author, "author"),
        at: text(o, "at"),
        ...readContent(o),
        ...askIn(o.ask),
        ...(replyTo === undefined ? {} : { replyTo }),
      };
    }
    case "edit":
      return {
        type: "edit",
        ...target,
        id: text(o, "id"),
        author: readAuthor(o.author, "author"),
        at: text(o, "at"),
        ...readContent(o),
        ...askIn(o.ask),
      };
    case "retract":
      return {
        type: "retract",
        ...target,
        id: text(o, "id"),
        author: readAuthor(o.author, "author"),
        at: text(o, "at"),
      };
    case "read":
      return {
        type: "read",
        ...target,
        id: text(o, "id"),
        by: readAuthor(o.by, "by"),
      };
    case "status":
      return {
        type: "status",
        ...target,
        state: oneOf(o, "state", ["working", "idle", "gone"]),
      };
    case "activity":
      return {
        type: "activity",
        ...target,
        by: readAuthor(o.by, "by"),
        ...readDoing(o),
      };
    default:
      return null;
  }
}

// ------------------------------------------------------ server-sent events

/** One frame of an event stream; no `data`: only the cursor moves. */
export interface Frame {
  id?: string;
  data?: string;
}

export function frame(f: Frame): string {
  return `${f.id === undefined ? "" : `id: ${f.id}\n`}${f.data === undefined ? "" : `data: ${f.data}\n`}\n`;
}

/** Takes an event stream's text as it comes and gives the frames it completes. */
export function frames(): (chunk: string) => Frame[] {
  let rest = "";
  let now: Frame = {};
  return (chunk) => {
    const out: Frame[] = [];
    rest += chunk;
    for (;;) {
      const at = rest.search(/[\r\n]/);
      if (at < 0) return out;
      // A lone \r at the end may be half of \r\n.
      if (rest[at] === "\r" && at === rest.length - 1) return out;
      const line = rest.slice(0, at);
      rest = rest.slice(at + (rest.startsWith("\r\n", at) ? 2 : 1));
      if (line === "") {
        if (now.id !== undefined || now.data !== undefined) out.push(now);
        now = {};
        continue;
      }
      const colon = line.indexOf(":");
      const key = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
      if (key === "id") now.id = value;
      else if (key === "data")
        now.data = now.data === undefined ? value : `${now.data}\n${value}`;
    }
  };
}
