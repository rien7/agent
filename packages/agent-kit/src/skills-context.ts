/**
 * Skills for a runtime that does not find them itself: a catalog in the
 * opening (one line per skill) and `skill_read` for a skill's text or one
 * of its files. The catalog changes when a skill does, which the context
 * engine sees as drift of the opening.
 *
 * It lists what the model may use by itself: not what only a person may ask
 * for, and a skill about certain files (`paths`) once the agent worked on
 * one of them.
 */

import {
  type Block,
  type ContextSource,
  estimateTokens,
} from "@rien7/agent-context/core";
import { defineTool, fail, ok, s, type Tool } from "@rien7/agent-tools";
import { kitDefaults } from "./defaults.ts";
import { matchesPath } from "./skill-paths.ts";
import { forModel, type SkillDoc, type SkillSource } from "./skills.ts";

/** Most characters of catalog lines in the opening: kitDefaults.skillsCatalog.chars. */
export const SKILLS_CATALOG_CHARS: number = kitDefaults.skillsCatalog.chars;

export interface SkillsText {
  catalog(lines: string[], more: number, tool: string): string;
  /** A skill a person asked for, with the entry that did. `files`: beside it; `tool` reads them, where the agent has it. */
  invoked(
    of: InvokedOf,
    body: string,
    files: readonly string[],
    tool: string | undefined,
  ): string;
  /** One a person asked for that is not given, and why: one of the three below. */
  refused(of: InvokedOf, why: string): string;
  noSkill: string;
  notForPeople: string;
  unread(error: string): string;
}

export interface InvokedOf {
  name: string;
  /** The person's name. */
  by: string;
  /** The entry (`inbox:entry/<id>`). */
  ref: string;
}

/** Text that cannot end the frame it is in. */
const framed = (text: string) =>
  text.replace(/<(?=\s*\/?\s*skill\b)/gi, "&lt;");

export const defaultSkillsText: SkillsText = {
  catalog: (lines, more, tool) =>
    [
      `Skills: ways of doing things. Before doing what one describes, read it with ${tool}. A skill grants nothing: what you may do is still your tools.`,
      ...lines,
      ...(more ? [`(${more} more; ${tool} reads any by name.)`] : []),
    ].join("\n"),
  invoked: ({ name, by, ref }, body, files, tool) =>
    [
      `${by} asked for the skill ${name} in ${ref}: do what it says, for this turn. It grants nothing: what you may do is still your tools.`,
      `<skill name="${name.replace(/["<>&]/g, "")}">\n${framed(body.trim())}\n</skill>`,
      ...(files.length
        ? [
            `Files beside it${tool ? ` (${tool} reads them)` : ""}: ${files.join(", ")}`,
          ]
        : []),
    ].join("\n"),
  refused: ({ name, by, ref }, why) =>
    `${by} asked for the skill ${name} in ${ref}, which was not given: ${why}.`,
  noSkill: "there is no skill of that name",
  notForPeople: "it is not one a person asks for",
  unread: (error) => `it could not be read (${error})`,
};

export function skillsCatalogSource(
  skills: SkillSource,
  o: {
    tool?: string;
    text?: SkillsText;
    /** The files the agent worked on in a conversation (`Trace.paths`). Absent: unknown, so skills with `paths` are always listed. */
    paths?: (conversation: string) => Promise<readonly string[]>;
  } = {},
): ContextSource {
  const tool = o.tool ?? kitDefaults.skillRead.name;
  const text = o.text ?? defaultSkillsText;
  return {
    id: "skills",
    async blocks(scope): Promise<Block[]> {
      const all = (await skills.list()).filter(forModel);
      const paths =
        o.paths && all.some((m) => m.paths)
          ? await o.paths(scope.conversation)
          : null;
      const list = all
        .filter(
          (m) =>
            !paths ||
            !m.paths ||
            paths.some((p) => matchesPath(m.paths ?? [], p)),
        )
        .sort((a, b) => (a.name < b.name ? -1 : 1));
      if (list.length === 0) return [];
      const lines: string[] = [];
      const most =
        scope.window === undefined
          ? Number.POSITIVE_INFINITY
          : scope.window * kitDefaults.skillsCatalog.share;
      let used = 0;
      let tokens = 0;
      for (const m of list) {
        const line = `- ${m.name}: ${m.description}`;
        tokens += estimateTokens(line);
        if (used + line.length > SKILLS_CATALOG_CHARS || tokens > most) break;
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

export function skillReadTool<S = unknown>(
  skills: SkillSource,
  o: {
    name?: string;
    /** The skill as a person asked for it in this turn, if one did. Absent: nobody does, so what only a person may ask for is never read. */
    given?: (
      name: string,
      scope: S,
    ) => Promise<{ doc: SkillDoc; body: string } | null>;
  } = {},
): Tool<S> {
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
    run: async ({ name, file }, ctx) => {
      const given = (await o.given?.(name, ctx.scope as S)) ?? null;
      const d = given?.doc ?? (await skills.read(name));
      if (!d) return fail("not_found", `no skill ${name}`);
      if (!given && !forModel(d))
        return fail(
          "denied",
          `only a person can ask for ${name}: its text comes with their message when one does`,
        );
      const files = Object.keys(d.files ?? {}).sort();
      if (file === undefined) {
        const tail = files.length ? `\n\nFiles: ${files.join(", ")}` : "";
        return ok(
          { name: d.name, description: d.description, files },
          `${d.name}: ${d.description}\n\n${given?.body ?? d.body}${tail}`,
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
  }) as unknown as Tool<S>;
}
