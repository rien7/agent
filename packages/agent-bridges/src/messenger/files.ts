import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Attachment } from "@rien7/agent-inbox";
import { bridgesDefaults } from "../defaults.ts";
import type { Fetch } from "./session.ts";
import type { MessengerText } from "./text.ts";

export type FileKind = "image" | "file" | "voice" | "audio" | "video";

/** A file someone sent. Its bytes are fetched only when asked for. */
export interface InboundFile {
  /**
   * The same for the same file of the same message: a message that comes
   * again (the inbox could not take it) asks for its files again, and what is
   * stored under this key already need not be fetched.
   */
  key: string;
  kind: FileKind;
  /** The name its sender gave it: not a path to trust. */
  name: string | null;
  /** What the platform or the sender says it is. */
  mediaType?: string;
  size?: number;
  /** Who sent it (`IngestInput.author.id`), and where. */
  from: string;
  chat: string;
  /** Rejects with `TooLarge` past `maxFileBytes`. */
  bytes(): Promise<Uint8Array>;
}

export interface OpenedFile {
  bytes: Uint8Array;
  mediaType?: string;
}

/** Where files are kept: the host's. A record's attachment is only an address (`Attachment.uri`). */
export interface MessengerFiles {
  /** Keep a file that came. Null: it is not kept. Without `save` none is. */
  save?(file: InboundFile): Promise<Attachment | null>;
  /** The bytes of an attachment that goes out. Without `open` the bridge takes no attachments. */
  open?(attachment: Attachment): Promise<OpenedFile>;
}

export class TooLarge extends Error {
  constructor() {
    super("the file is too large");
    this.name = "TooLarge";
  }
}

/** The body, given up past `max` bytes: by what it says of itself, then while reading. */
export async function readCapped(
  res: Response,
  max: number,
): Promise<Uint8Array> {
  if (Number(res.headers.get("content-length") ?? 0) > max) {
    await res.body?.cancel().catch(() => undefined);
    throw new TooLarge();
  }
  const parts: Uint8Array[] = [];
  let total = 0;
  const reader = res.body?.getReader();
  for (;;) {
    const got = await reader?.read();
    if (!got || got.done) break;
    total += got.value.length;
    if (total > max) {
      await reader?.cancel().catch(() => undefined);
      throw new TooLarge();
    }
    parts.push(got.value);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.length;
  }
  return all;
}

/** What a message's files became: attachments, and a text for each that is none. */
export async function takeFiles(
  files: readonly InboundFile[],
  o: {
    save: MessengerFiles["save"] | undefined;
    text: MessengerText;
    maxBytes: number;
    signal: AbortSignal;
    onError: ((e: unknown) => void) | undefined;
  },
): Promise<{ attachments: Attachment[]; notes: Map<InboundFile, string> }> {
  const attachments: Attachment[] = [];
  const notes = new Map<InboundFile, string>();
  for (const f of files) {
    if (o.signal.aborted) break;
    const note = (why: "failed" | "too_large" | "not_kept") =>
      notes.set(f, o.text.notTaken(f, why));
    if (!o.save) {
      note("not_kept");
      continue;
    }
    if ((f.size ?? 0) > o.maxBytes) {
      note("too_large");
      continue;
    }
    try {
      const kept = await o.save(f);
      if (kept) attachments.push(kept);
      else note("not_kept");
    } catch (e) {
      if (e instanceof TooLarge) note("too_large");
      else {
        o.onError?.(e);
        note("failed");
      }
    }
  }
  return { attachments, notes };
}

/** An attachment's bytes, or null (told to `onError`): a message does not wait for a file that cannot be read. */
export async function openFile(
  attachment: Attachment,
  open: MessengerFiles["open"] | undefined,
  onError: ((e: unknown) => void) | undefined,
): Promise<OpenedFile | null> {
  try {
    const f = await open?.(attachment);
    if (!f) return null;
    const mediaType =
      sniffImage(f.bytes) ?? f.mediaType ?? attachment.mediaType;
    return { bytes: f.bytes, ...(mediaType ? { mediaType } : {}) };
  } catch (e) {
    onError?.(e);
    return null;
  }
}

/** What an image is, by its bytes. */
export function sniffImage(
  bytes: Uint8Array,
): "image/jpeg" | "image/png" | "image/gif" | "image/webp" | null {
  const starts = (at: number, text: string) =>
    bytes.length >= at + text.length &&
    [...text].every((c, i) => bytes[at + i] === c.charCodeAt(0));
  if (starts(0, "\u00ff\u00d8\u00ff")) return "image/jpeg";
  if (starts(0, "\u0089PNG\r\n\u001a\n")) return "image/png";
  if (starts(0, "GIF87a") || starts(0, "GIF89a")) return "image/gif";
  if (starts(0, "RIFF") && starts(8, "WEBP")) return "image/webp";
  return null;
}

/** Loopback, private, link-local, shared, multicast and reserved addresses. */
export function privateAddress(ip: string): boolean {
  const v4 = ip.match(/^(?:::ffff:)?(\d+)\.(\d+)\.(\d+)\.(\d+)$/i);
  if (v4) {
    const [a, b, c] = v4.slice(1).map(Number) as [number, number, number];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b < 128) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b < 32) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0 && c === 0) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  // Of IPv6 only what is routed today (2000::/3), without what may carry an
  // IPv4 address inside it (6to4, Teredo).
  const v6 = ip.toLowerCase();
  return !/^[23]/.test(v6) || /^(2002:|2001:0?:|2001:0{1,4}:)/.test(v6);
}

export interface FetchPublicFileOptions {
  /** Default: bridgesDefaults.messenger.maxFileBytes. */
  maxBytes?: number;
  /** For each request. Default: bridgesDefaults.messenger.fileTimeoutMs. */
  timeoutMs?: number;
  fetch?: Fetch;
  /** A host's addresses. Default: the system's. */
  lookup?: (host: string) => Promise<string[]>;
}

/**
 * A file at an address someone else chose (a link the agent wrote), for
 * `MessengerFiles.open`: https only, each host on the way must have only
 * public addresses, at most 3 redirects. `mediaType` is by the bytes for an
 * image, otherwise what the server says.
 *
 * An address that changes between the look and the request is not caught: in a
 * network where that matters, give a `fetch` that goes through a proxy.
 */
export async function fetchPublicFile(
  url: string,
  options: FetchPublicFileOptions = {},
): Promise<OpenedFile> {
  const doFetch: Fetch = options.fetch ?? ((r) => fetch(r));
  const lookup =
    options.lookup ??
    (async (host) =>
      (await dnsLookup(host, { all: true })).map((x) => x.address));
  const { fileTimeoutMs, maxFileBytes } = bridgesDefaults.messenger;
  let at = new URL(url);
  for (let hop = 0; hop <= 3; hop++) {
    if (at.protocol !== "https:") throw new Error("only https is fetched");
    const host = at.hostname.replace(/^\[|\]$/g, "");
    const ips = isIP(host) ? [host] : await lookup(host);
    if (!ips.length || ips.some(privateAddress))
      throw new Error(`${host} is not a public address`);
    const res = await doFetch(
      new Request(at.href, {
        redirect: "manual",
        signal: AbortSignal.timeout(options.timeoutMs ?? fileTimeoutMs),
      }),
    );
    const next = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && next) {
      await res.body?.cancel().catch(() => undefined);
      at = new URL(next, at);
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const bytes = await readCapped(res, options.maxBytes ?? maxFileBytes);
    const mediaType =
      sniffImage(bytes) ??
      res.headers.get("content-type")?.split(";")[0]?.trim();
    return { bytes, ...(mediaType ? { mediaType } : {}) };
  }
  throw new Error("too many redirects");
}
