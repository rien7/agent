/**
 * MCP servers' prompts as skills a person asks for (`data.skill`,
 * `skill-use.ts`). A prompt's text is made by its server, from the arguments
 * the person gave, when they ask: so it is `live`, neither in the model's
 * catalog nor written where a runtime finds skills.
 */

import { hashKey, oneLine } from "@rien7/agent-inbox";
import type { McpPrompt } from "./mcp-connection.ts";
import { type McpContent, promptText } from "./mcp-content.ts";
import { argWords, type SkillArgs } from "./skill-args.ts";
import { type SkillMeta, type SkillSource, skillLimits } from "./skills.ts";

/** A server, as far as its prompts go. */
export interface PromptServer {
  /** Before each prompt's name, as before its tools'. */
  prefix: string;
  prompts: readonly McpPrompt[];
  /** The first argument is one word of a line, also where it is the only one. */
  leads?: true;
  /** These are of one mount point alone, and named by its id. `called`: what a person is told of it. */
  mount?: { id: string; called: string };
  get(
    name: string,
    args: Record<string, string>,
  ): Promise<readonly { role: string; content: McpContent }[]>;
  /** The reference a resource in it can be read by; `args`: those it was asked with. */
  refOf?(uri: string, args: Record<string, string>): string | undefined;
}

/** The arguments a prompt declares, out of what a person gave: a line is its words in order, and the last argument has the rest of them. */
export function promptArgs(
  p: McpPrompt,
  given: SkillArgs | undefined,
  /** The first is one word, whatever follows. */
  leads = false,
): Record<string, string> {
  const names = (p.arguments ?? []).map((a) => a.name);
  let values: (string | undefined)[];
  if (typeof given === "string") {
    const words = argWords(given);
    const last = names.length - 1;
    values = names.map((_, i) =>
      i < last || (leads && i === 0) ? words[i] : words.slice(i).join(" "),
    );
  } else
    values = names.map((n) =>
      given && Object.hasOwn(given, n) ? given[n] : undefined,
    );
  const missing = (p.arguments ?? []).filter(
    (a, i) => a.required && !values[i]?.trim(),
  );
  if (missing.length)
    throw new Error(
      `it needs the argument${missing.length > 1 ? "s" : ""} ${missing.map((a) => a.name).join(", ")}`,
    );
  return Object.fromEntries(
    names.flatMap((n, i) => (values[i]?.trim() ? [[n, values[i]]] : [])),
  );
}

const metaOf = (
  name: string,
  p: McpPrompt,
  mount: PromptServer["mount"],
): SkillMeta => {
  const of = mount ? ` (${oneLine(mount.called)})` : "";
  return {
    name,
    description: `${
      oneLine(p.description || p.title || p.name).slice(
        0,
        Math.max(0, skillLimits.description - of.length),
      ) || name
    }${of}`,
    ...(mount ? { mount: mount.id } : {}),
    invocation: "user",
    ...(p.arguments?.length ? { arguments: p.arguments } : {}),
    hash: hashKey(JSON.stringify(mount ? [p, mount] : p)),
  };
};

export function promptSkills(
  /** As they are now. */
  servers: () => readonly PromptServer[],
): SkillSource {
  const all = () => {
    const out = new Map<string, { server: PromptServer; prompt: McpPrompt }>();
    for (const server of servers())
      for (const prompt of server.prompts) {
        const own = prompt.name.replace(/[^A-Za-z0-9_-]/g, "_");
        const name = `${server.prefix}-${own}${server.mount ? `@${server.mount.id}` : ""}`;
        if (!out.has(name)) out.set(name, { server, prompt });
      }
    return out;
  };
  return {
    live: true,
    list: async () =>
      [...all()].map(([name, x]) => metaOf(name, x.prompt, x.server.mount)),
    async read(name, args) {
      const hit = all().get(name);
      if (!hit) return null;
      const { server, prompt } = hit;
      const given = promptArgs(prompt, args, server.leads);
      const messages = await server.get(prompt.name, given);
      return {
        ...metaOf(name, prompt, server.mount),
        body: promptText(messages, (uri) => server.refOf?.(uri, given)),
      };
    },
  };
}
