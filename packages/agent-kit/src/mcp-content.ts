/**
 * What an MCP server's content is to a model: its text, and one line for
 * what is not text. Bytes are counted, not shown: base64 tells a model
 * nothing.
 *
 * Pure: no IO.
 */

export type McpContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: string; [k: string]: unknown };

const line = (...parts: unknown[]) =>
  parts
    .filter((p) => typeof p === "string" && p.trim() !== "")
    .join(" ")
    .replace(/\s+/g, " ");
const bytes = (what: string, type: unknown, data: unknown) =>
  `[${line(what, type)}, ${String(data ?? "").length} base64 chars]`;

/** What `resources/read` gives of one resource, or a block embeds. */
export function resourceText(r: Record<string, unknown>): string | undefined {
  if (typeof r.text === "string") return r.text;
  if (r.blob !== undefined)
    return line(bytes("binary", r.mimeType, r.blob), r.uri);
  return undefined;
}

/** A content block as text. `refOf`: the reference a linked resource can be read by. */
export function blockText(
  c: McpContent,
  refOf?: (uri: string) => string | undefined,
): string {
  const x = c as Record<string, unknown>;
  if (c.type === "text") return String(x.text ?? "");
  if (c.type === "image" || c.type === "audio")
    return bytes(c.type, x.mimeType, x.data);
  if (c.type === "resource_link") {
    const ref = typeof x.uri === "string" ? refOf?.(x.uri) : undefined;
    return line(
      `[${line("resource", x.title ?? x.name, x.mimeType)}]`,
      x.uri,
      ref && `(${ref})`,
    );
  }
  if (c.type === "resource") {
    const text = resourceText((x.resource ?? {}) as Record<string, unknown>);
    if (text !== undefined) return text;
  }
  return JSON.stringify(c);
}

/** What `prompts/get` gives, as one text; who says what is told where it is not all the user's. */
export function promptText(
  messages: readonly { role: string; content: McpContent }[],
  refOf?: (uri: string) => string | undefined,
): string {
  const one = messages.every((m) => m.role === "user");
  return messages
    .map(({ role, content }) => {
      const text = blockText(content, refOf);
      return one ? text : `${role}:\n${text}`;
    })
    .join("\n\n");
}
