/**
 * MCP servers' resources as records that references point at: a `Resolver`
 * for `context_resolve`. `mcp:<plugin>/<server>` is the list of what a
 * server has, and each of these has a reference of its own (`mcp-refs.ts`).
 *
 * A resource is read when its first page is asked for. The rest comes from
 * what was read then, so the pages are of one text; the next time it is read
 * anew. So nothing has to be told of an update (`resources/updated`).
 *
 * What a model is given is text: of anything else, one line that says what
 * it is.
 */

import { pageText, type Resolver } from "@rien7/agent-context/core";
import { oneLine } from "@rien7/agent-inbox";
import { kitDefaults } from "./defaults.ts";
import type { McpResource, McpResourceTemplate } from "./mcp-connection.ts";
import { resourceText } from "./mcp-content.ts";
import { readResourceId, resourceRef, templateRef } from "./mcp-refs.ts";

/** A server, as far as its resources go. */
export interface ResourceServer {
  /** As references have it. */
  name: string;
  /** What it is called, where that is not its `name`. */
  label?: string;
  resources: readonly McpResource[];
  templates: readonly McpResourceTemplate[];
  /** What a resource has in it; null: the server has none by this URI. */
  read(uri: string): Promise<readonly Record<string, unknown>[] | null>;
}

const about = (r: { title?: string; name: string; description?: string }) => {
  const name = oneLine(r.title ?? r.name) || "resource";
  const more = oneLine(r.description ?? "");
  return {
    name: name.replace(/[[\]]/g, " ").slice(0, 200),
    more: more ? `: ${more.slice(0, 300)}` : "",
  };
};

function listText(kind: string, s: ResourceServer) {
  const type = (r: { mimeType?: string }) =>
    r.mimeType ? ` (${oneLine(r.mimeType)})` : "";
  const refs = s.resources.map((r) => resourceRef(kind, s.name, r.uri));
  const patterns = s.templates.map((t) => {
    const { name, more } = about(t);
    const ref = templateRef(kind, s.name, t.uriTemplate);
    return `- ${name}${type(t)}: ${ref ?? oneLine(t.uriTemplate)}${more}`;
  });
  return {
    refs,
    text: [
      ...s.resources.map((r, i) => {
        const { name, more } = about(r);
        return `- [${name}](${refs[i]})${type(r)}${more}`;
      }),
      ...(patterns.length
        ? [
            "By a pattern: put a value in place of each {name}, any character but letters, digits and - in it as _ and its two hex digits.",
            ...patterns,
          ]
        : []),
    ].join("\n"),
  };
}

export function resourceResolver(o: {
  kind: string;
  /** Those whose resources the agent may read, as they are now. */
  servers: () => readonly ResourceServer[];
}): Resolver {
  /** Texts being read page by page, the last used last. */
  const kept = new Map<string, { text: string; mimeType?: string }>();

  async function textOf(s: ResourceServer, uri: string) {
    const contents = await s.read(uri);
    if (!contents?.length) return null;
    const mimeType = contents[0]?.mimeType;
    return {
      text: contents
        .map((c) => resourceText(c) ?? "")
        .filter(Boolean)
        .join("\n\n"),
      ...(typeof mimeType === "string" ? { mimeType } : {}),
    };
  }

  return {
    id: `resources:${o.kind}`,
    kinds: [o.kind],
    async resolve(ref, { budget, cursor }) {
      const at = readResourceId(ref.id);
      const s = at && o.servers().find((x) => x.name === at.server);
      if (!at || !s) return null;
      const { uri } = at;
      if (uri === undefined) {
        const { text, refs } = listText(o.kind, s);
        if (!text) return null;
        return {
          ref: ref.text,
          kind: o.kind,
          title: `resources of ${oneLine(s.label ?? s.name)}`,
          ...pageText(text, budget, cursor),
          refs,
        };
      }
      const had = cursor === undefined ? undefined : kept.get(ref.text);
      const got = had ?? (await textOf(s, uri));
      kept.delete(ref.text);
      if (!got) return null;
      const page = pageText(got.text, budget, cursor);
      if (page.more !== undefined) kept.set(ref.text, got);
      for (const k of kept.keys()) {
        if (kept.size <= kitDefaults.mcp.pagesKept) break;
        kept.delete(k);
      }
      const listed = s.resources.find((r) => r.uri === uri);
      const mimeType = got.mimeType ?? listed?.mimeType;
      return {
        ref: ref.text,
        kind: o.kind,
        ...(listed ? { title: about(listed).name } : {}),
        attrs: { server: s.name, uri, ...(mimeType ? { mimeType } : {}) },
        ...page,
      };
    },
  };
}
