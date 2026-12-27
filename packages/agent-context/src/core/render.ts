/**
 * Turning packed blocks into text. Hosts bring their own renderer for their
 * framing and copy; the default is a neutral tag format with no wording,
 * measured by the packer exactly as it will be sent.
 *
 * A renderer keeps a block's text inside its frame: text that would close
 * the block or open another (a message quoting the format, say) must not
 * read as framing. The default escapes the `<` of any `<context` or
 * `</context` in text and summaries and leaves all other text as it is.
 *
 * Pure: no IO.
 */

import type { Block, Delivery } from "./blocks.ts";

/** Count-level blocks of one source, shown as a single line. */
export interface Group {
  source: string;
  delivery: Delivery;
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

/** Text made unable to close or open a `<context>` tag. */
export const framedText = (text: string) =>
  text.replace(/<(?=\s*\/?\s*context\b)/gi, "&lt;");

const open = (b: Block, extra = "") => {
  let a = `id="${attr(b.id)}" source="${attr(b.source)}"`;
  if (b.ref) a += ` ref="${attr(b.ref)}"`;
  if (b.standing) a += ` standing="${b.standing}"`;
  for (const [k, v] of Object.entries(b.attrs ?? {})) a += ` ${k}="${attr(v)}"`;
  return `<context ${a}${extra}>`;
};

export const defaultRenderer: Renderer = {
  full: (b) => `${open(b)}\n${framedText(b.text)}\n</context>`,
  summary: (b) =>
    `${open(b, ' level="summary"')}${framedText(b.summary ?? "")}</context>`,
  group: (g) =>
    `<context source="${attr(g.source)}" level="count" count="${g.ids.length}"${
      g.refs.length ? ` refs="${attr(g.refs.join(" "))}"` : ""
    }/>`,
  separator: "\n\n",
};
