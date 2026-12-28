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
 * | `POST /chats` (`WireOpen`) | `BridgeTarget` |
 * | `GET /events?after=<cursor>` | server-sent events, each a `WireEvent` |
 *
 * - **Ids.** A message's id is the key it was sent with, chosen by its
 *   sender and unique in the chat. So a send that is repeated is the same
 *   message, and each side can tell its own messages from the other's.
 * - **Cursor.** Messages, edits and retractions carry a cursor (the event's
 *   `id:`). `after` it, the stream goes on with what came next; without
 *   one, from the start. An `id:` alone moves the cursor past what was not
 *   for this peer. `read` and `status` carry none: where everyone has read
 *   to is said again at each connection, and status is live.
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

export type WireEvent =
  | ({
      type: "message";
      id: string;
      author: WireAuthor;
      at: string;
      text: string;
      attachments?: Attachment[];
      actions?: OutAction[];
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
  | ({ type: "status"; state: BridgeState } & BridgeTarget);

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

/** The body of a message or an edit; its quick replies as `data.actions`, for a host that shows them. */
export function bodyOf(said: {
  text: string;
  attachments?: Attachment[];
  actions?: OutAction[];
}): EntryBody {
  return {
    text: said.text,
    ...(said.attachments ? { attachments: said.attachments } : {}),
    ...(said.actions ? { data: { actions: said.actions } } : {}),
  };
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
