/**
 * How a server's resources are referred to: `mcp:<plugin>/<server>/<uri>`,
 * and `mcp:<plugin>/<server>` for the list of them.
 *
 * A reference's grammar (`core/refs` in `@rien7/agent/context`) has no `%`
 * and no `:` in an id, so a URI is written with `_` before the two hex
 * digits of a byte: `file:///docs/a.md` is `file_3A_2F_2F/docs/a.md`. One
 * URI is written in one way, and read back exactly. A character outside
 * ASCII that was not escaped is read as itself.
 *
 * Pure: no IO.
 */

import { hashKey } from "@rien7/agent-inbox";

const hex = (byte: number) =>
  `_${byte.toString(16).toUpperCase().padStart(2, "0")}`;
const bytes = (s: string) => [...new TextEncoder().encode(s)].map(hex).join("");

/** Text as part of an id: letters, digits and `-` as they are, `.` inside a segment, `/` between two. */
function written(text: string): string {
  let out = "";
  const chars = [...text];
  for (const [i, c] of chars.entries()) {
    const before = out.at(-1);
    const after = chars[i + 1];
    const inside =
      before !== undefined &&
      before !== "/" &&
      after !== undefined &&
      after !== "/";
    out += /[A-Za-z0-9-]/.test(c) || (/[./]/.test(c) && inside) ? c : bytes(c);
  }
  return out;
}

/** What `written` made of a text; null: it did not make this. */
function read(id: string): string | null {
  const out: number[] = [];
  const enc = new TextEncoder();
  for (let i = 0; i < id.length; i++) {
    if (id[i] !== "_") {
      const c = String.fromCodePoint(id.codePointAt(i) as number);
      out.push(...enc.encode(c));
      i += c.length - 1;
      continue;
    }
    const h = id.slice(i + 1, i + 3);
    if (!/^[0-9A-Fa-f]{2}$/.test(h)) return null;
    out.push(Number.parseInt(h, 16));
    i += 2;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      new Uint8Array(out),
    );
  } catch {
    return null;
  }
}

/** The ref kind of a plugin's resources: `mcp:<plugin>`, each plugin its own. A name that a kind cannot hold as it is gets a hash behind it. */
export function resourceKind(plugin: string): string {
  if (/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(plugin))
    return `mcp:${plugin.replaceAll("-", "_")}`;
  const near = plugin.toLowerCase().replace(/[^a-z0-9]+/g, "_");
  return `mcp:p_${near}_${hashKey(plugin)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "_")}`;
}

/** The reference of a resource, or without `uri` of the server's list of them. */
export const resourceRef = (kind: string, server: string, uri?: string) =>
  `${kind}/${written(server).replaceAll("/", hex(0x2f))}${uri === undefined ? "" : `/${written(uri)}`}`;

/** The server and the URI in a reference's id; null: it is none of these. */
export function readResourceId(
  id: string,
): { server: string; uri?: string } | null {
  const at = id.indexOf("/");
  const server = read(at < 0 ? id : id.slice(0, at));
  if (server === null) return null;
  if (at < 0) return { server };
  const uri = read(id.slice(at + 1));
  return uri === null ? null : { server, uri };
}

/**
 * A URI template as a reference to fill in: its literal text written as in
 * any other, its `{name}`s left. Null: it has more to it than names.
 */
export function templateRef(
  kind: string,
  server: string,
  template: string,
): string | null {
  const parts = template.split(/(\{\+?\w+\})/);
  if (parts.some((p, i) => i % 2 === 0 && /[{}]/.test(p))) return null;
  // Written with a letter in each name's place, so that what is beside one is written as inside.
  const text = parts.map((p, i) => (i % 2 ? "x" : p));
  const out = text.map((p, i) => {
    if (i % 2) return (parts[i] as string).replace("+", "");
    const [a, b] = [i > 0 ? "x" : "", i < text.length - 1 ? "x" : ""];
    const w = written(a + p + b);
    return w.slice(a.length, w.length - b.length);
  });
  return `${resourceRef(kind, server)}/${out.join("")}`;
}
