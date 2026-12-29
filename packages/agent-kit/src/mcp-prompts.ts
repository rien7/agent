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
  /** A prompt as it takes what a person gave, where that is not as it is listed. */
  taking?(p: McpPrompt, given: SkillArgs | undefined): McpPrompt;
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
): Record<string, string> {
  const names = (p.arguments ?? []).map((a) => a.name);
  let values: (string | undefined)[];
  if (typeof given === "string") {
    const words = argWords(given);
    const last = names.length - 1;
    values = names.map((_, i) =>
      i < last ? words[i] : words.slice(i).join(" "),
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

const metaOf = (name: string, p: McpPrompt): SkillMeta => ({
  name,
  description:
    oneLine(p.description || p.title || p.name).slice(
      0,
      skillLimits.description,
    ) || name,
  invocation: "user",
  ...(p.arguments?.length ? { arguments: p.arguments } : {}),
  hash: hashKey(JSON.stringify(p)),
});

export function promptSkills(
  /** As they are now. */
  servers: () => readonly PromptServer[],
): SkillSource {
  const all = () => {
    const out = new Map<string, { server: PromptServer; prompt: McpPrompt }>();
    for (const server of servers())
      for (const prompt of server.prompts) {
        const own = prompt.name.replace(/[^A-Za-z0-9_-]/g, "_");
        const name = `${server.prefix}-${own}`;
        if (!out.has(name)) out.set(name, { server, prompt });
      }
    return out;
  };
  return {
    live: true,
    list: async () => [...all()].map(([name, x]) => metaOf(name, x.prompt)),
    async read(name, args) {
      const hit = all().get(name);
      if (!hit) return null;
      const { server, prompt } = hit;
      const given = promptArgs(server.taking?.(prompt, args) ?? prompt, args);
      const messages = await server.get(prompt.name, given);
      return {
        ...metaOf(name, prompt),
        body: promptText(messages, (uri) => server.refOf?.(uri, given)),
      };
    },
  };
}
