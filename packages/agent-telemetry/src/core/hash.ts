/**
 * Blob ids: the same text is the same id, so a text kept twice is stored
 * once.
 *
 * Pure: no IO.
 */

import type { BlobRef } from "./types.ts";

/** 64-bit FNV-1a variant as hex, plus the length: identity for storage, not security. */
export function blobId(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0xcbf29ce4;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x01000193) >>> 0;
    h2 = (h2 ^ (h1 >>> 7)) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}-${text.length.toString(36)}`;
}

export function blobRef(text: string): BlobRef {
  return { blob: blobId(text), chars: text.length };
}

export function isBlobRef(v: unknown): v is BlobRef {
  return (
    v !== null &&
    typeof v === "object" &&
    typeof (v as BlobRef).blob === "string" &&
    typeof (v as BlobRef).chars === "number"
  );
}
