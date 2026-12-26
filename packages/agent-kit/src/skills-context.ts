/**
 * Skills for a runtime that does not find them itself: a catalog in the
 * opening (one line per skill) and `skill_read` for a skill's text or one
 * of its files. The catalog changes when a skill does, which the context
 * engine sees as drift of the opening.
 */

import type { Block, ContextSource } from "@rien7/agent-context/core";
import { defineTool, fail, ok, s, type Tool } from "@rien7/agent-tools";
import { kitDefaults } from "./defaults.ts";
import type { SkillSource } from "./skills.ts";

/** Characters of catalog lines in the opening: kitDefaults.skillsCatalog.chars. */
export const SKILLS_CATALOG_CHARS: number = kitDefaults.skillsCatalog.chars;

export interface SkillsText {
  catalog(lines: string[], more: number, tool: string): string;
}

export const defaultSkillsText: SkillsText = {
  catalog: (lines, more, tool) =>
    [
      `Skills: ways of doing things. Before doing what one describes, read it with ${tool}. A skill grants nothing: what you may do is still your tools.`,
      ...lines,
      ...(more ? [`(${more} more; ${tool} reads any by name.)`] : []),
    ].join("\n"),
};

export function skillsCatalogSource(
  skills: SkillSource,
  o: { tool?: string; text?: SkillsText } = {},
): ContextSource {
  const tool = o.tool ?? kitDefaults.skillsCatalog.tool;
  const text = o.text ?? defaultSkillsText;
  return {
    id: "skills",
    async blocks(): Promise<Block[]> {
      const list = (await skills.list()).sort((a, b) =>
        a.name < b.name ? -1 : 1,
      );
      if (list.length === 0) return [];
      const lines: string[] = [];
      let used = 0;
      for (const m of list) {
        const line = `- ${m.name}: ${m.description}`;
        if (used + line.length > SKILLS_CATALOG_CHARS) break;
        lines.push(line);
        used += line.length + 1;
      }
      return [
        {
          id: "skills.catalog",
          source: "skills",
          delivery: "stable",
          priority: 500,
          text: text.catalog(lines, list.length - lines.length, tool),
          summary: `${list.length} skills`,
        },
      ];
    },
  };
}

export function skillReadTool(
  skills: SkillSource,
  o: { name?: string } = {},
): Tool<unknown> {
  return defineTool({
    name: o.name ?? kitDefaults.skillRead.name,
    description:
      "Read a skill: its text, and the files beside it by path. Read one before doing what it describes.",
    input: s.object({
      name: s.string().describe("The skill's name, as listed."),
      file: s
        .string()
        .optional()
        .describe(
          "A file of the skill, by its path; absent: the skill's text.",
        ),
    }),
    effect: "read",
    run: async ({ name, file }) => {
      const d = await skills.read(name);
      if (!d) return fail("not_found", `no skill ${name}`);
      const files = Object.keys(d.files ?? {}).sort();
      if (file === undefined) {
        const tail = files.length ? `\n\nFiles: ${files.join(", ")}` : "";
        return ok(
          { name: d.name, description: d.description, files },
          `${d.name}: ${d.description}\n\n${d.body}${tail}`,
        );
      }
      const v = d.files?.[file];
      if (v === undefined)
        return fail("not_found", `skill ${name} has no file ${file}`);
      return typeof v === "string"
        ? ok({ name: d.name, file }, v)
        : ok(
            { name: d.name, file, bytes: v.byteLength },
            `${file}: ${v.byteLength} bytes, not text.`,
          );
    },
  }) as Tool<unknown>;
}
