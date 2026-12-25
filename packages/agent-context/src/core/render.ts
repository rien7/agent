/**
 * Turning packed blocks into text. Hosts bring their own renderer for their
 * framing and copy; the default is a neutral tag format with no wording,
 * measured by the packer exactly as it will be sent.
 *
 * Pure: no IO.
 */

import type { Block } from "./blocks.ts";

/** Count-level blocks of one source, shown as a single line. */
export interface Group {
  source: string;
  delivery: "stable" | "turn" | "once";
  ids: string[];
  refs: string[];
}

export interface Renderer {
  full(block: Block): string;
  summary(block: Block): string;
  group(group: Group): string;
  /** Between rendered parts. */
  separator: string;
}

const attr = (v: string) =>
  v
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

const open = (b: Block, extra = "") =>
  `<context id="${attr(b.id)}" source="${attr(b.source)}"${b.ref ? ` ref="${attr(b.ref)}"` : ""}${extra}>`;

export const defaultRenderer: Renderer = {
  full: (b) => `${open(b)}\n${b.text}\n</context>`,
  summary: (b) => `${open(b, ' level="summary"')}${b.summary ?? ""}</context>`,
  group: (g) =>
    `<context source="${attr(g.source)}" level="count" count="${g.ids.length}"${
      g.refs.length ? ` refs="${attr(g.refs.join(" "))}"` : ""
    }/>`,
  separator: "\n\n",
};
