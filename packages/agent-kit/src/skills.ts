/**
 * Skills: ways of doing things, as text the model reads when it does what
 * one describes. A skill grants nothing: what the agent may do is still its
 * tools and their policies.
 *
 * A skill is `SKILL.md` (frontmatter `name`, `description`; a markdown
 * body) and files beside it, the common layout runtimes read. Where it is
 * kept does not matter: a `SkillSource` lists them (`name`, `description`,
 * `hash`) and reads one.
 *
 * The other frontmatter keys are kept as written (`frontmatter`) and say on
 * what terms the skill is used (`SkillTerms`): by whom, with which
 * arguments, about which files, with which tools. Sources here:
 *
 * - `inlineSkills(skills)`: written in code (a plugin's own);
 * - `kvSkills(kv)`: in any key-value store (the kit's: SQLite, Postgres),
 *   writable by the host (`SkillStore`);
 * - `dirSkills(dir)` (`/skills-fs`): a directory of skill folders.
 *
 * How they reach the runtime is the adapter's: written where the runtime
 * finds skills itself (`carries.skills`), or else a catalog in the opening
 * and `skill_read`.
 *
 * Pure: no IO.
 */

import { hashKey } from "@rien7/agent-inbox";
import {
  fieldsOf,
  fieldValue,
  isFalse,
  isTrue,
  onlyByName,
  sayOnlyByName,
  splitOutside,
  without,
} from "./frontmatter.ts";
import { keySegment, segmentName } from "./keys.ts";
import { isObject, isString } from "./shape.ts";
import type { SkillArgs } from "./skill-args.ts";
import { checkKv } from "./stores.ts";
import type { KeyValue } from "./types.ts";

export interface SkillInput {
  /** Lowercase words joined by `-`, at most 64 characters. */
  name: string;
  /** When to use it: what the catalog shows. */
  description: string;
  /** The text after the frontmatter. */
  body: string;
  /** The other keys of the frontmatter, as written there (`argument-hint: "[file]"`, one a line). `SkillTerms` is read off it. */
  frontmatter?: string;
  /** Files beside `SKILL.md`, by path relative to the skill's folder. */
  files?: Readonly<Record<string, string | Uint8Array>>;
}

/**
 * Who may use a skill: the model, when it does what the skill describes; a
 * person, by asking for it by name; or both.
 */
export type SkillInvocation = "model" | "user" | "both";

/** An argument a skill takes, for whoever asks a person for it. */
export interface SkillArgument {
  name: string;
  description?: string;
  required?: boolean;
}

/** On what terms a skill is used. Absent: nothing was said. */
export interface SkillTerms {
  /**
   * From `disable-model-invocation` and `user-invocable`, and
   * `policy.allow_implicit_invocation` in `agents/openai.yaml`: every one of
   * them can take away, none gives back. Absent: both.
   */
  invocation?: SkillInvocation;
  /** `argument-hint`: what to show a person who is about to give arguments. */
  argumentHint?: string;
  /** `arguments`: their names, in order. */
  arguments?: readonly SkillArgument[];
  /** `paths`: globs; the model is told of the skill once it worked on a file they match. */
  paths?: readonly string[];
  /**
   * `allowed-tools`: in a turn a person asked for the skill, the only tools
   * of the kit it may use. It grants none: what a tool may do, and who is
   * asked, stays as it is.
   */
  allowedTools?: readonly string[];
}

export interface SkillMeta extends SkillTerms {
  name: string;
  description: string;
  /** The one mount point it is of, by id (an MCP prompt that takes other arguments at each). */
  mount?: string;
  /** Changes when anything in the skill does. */
  hash: string;
}

export interface SkillDoc extends SkillInput, SkillMeta {}

export interface SkillSource {
  list(): Promise<SkillMeta[]>;
  /** `args`: what a person gave with it, for a `live` source; another puts nothing of them in. */
  read(name: string, args?: SkillArgs): Promise<SkillDoc | null>;
  /**
   * Its skills' texts are made when a person asks for one, from the
   * arguments they give (an MCP server's prompts). So they are for people
   * only: not in the model's catalog, and not written where a runtime finds
   * skills. The text is given as it is read. A name another skill has is
   * that one's.
   */
  live?: true;
}

/** Skills the host keeps and edits (an app's, say). The agent has no tool to write them. */
export interface SkillStore extends SkillSource {
  /** `base`: the hash it was edited from (null: must be new); a skill changed since fails `SkillConflict`. */
  put(
    skill: SkillInput,
    options?: { base?: string | null },
  ): Promise<SkillMeta>;
  remove(name: string): Promise<void>;
}

export class SkillConflict extends Error {
  constructor(
    readonly name: string,
    readonly current: string | null,
  ) {
    super(`skill ${name} changed (now ${current ?? "absent"})`);
    this.name = "SkillConflict";
  }
}

export const skillLimits = {
  name: 64,
  description: 1024,
  /** Bytes of SKILL.md and its files together. */
  bytes: 512 * 1024,
  files: 64,
  /** `paths`: globs, and characters of one; what is over is not looked at. */
  paths: 32,
  pathChars: 256,
} as const;

const CODEX = "agents/openai.yaml";

/** The terms in a skill's frontmatter and files. `invocation: null`: nobody may use it. */
function termsOf(
  s: Pick<SkillInput, "frontmatter"> & {
    files?: Readonly<Record<string, unknown>>;
  },
): Omit<SkillTerms, "invocation"> & { invocation?: SkillInvocation | null } {
  const fields = fieldsOf(s.frontmatter ?? "");
  const list = (key: string, at: RegExp) => {
    const v = fieldValue(fields, key);
    return typeof v === "string" ? splitOutside(v, at) : v;
  };
  const codex = s.files?.[CODEX];
  const model =
    !isTrue(fieldValue(fields, "disable-model-invocation")) &&
    !(typeof codex === "string" && onlyByName(codex));
  const person = !isFalse(fieldValue(fields, "user-invocable"));
  const hint = fieldValue(fields, "argument-hint");
  const names = list("arguments", /[\s,]/);
  const paths = list("paths", /,/)
    ?.filter((p) => p.length <= skillLimits.pathChars)
    .slice(0, skillLimits.paths);
  const tools = list("allowed-tools", /[\s,]/);
  return {
    ...(model && person
      ? {}
      : { invocation: model ? "model" : person ? "user" : null }),
    // `[file]` is a hint, not a list of one.
    ...(hint === null
      ? {}
      : {
          argumentHint:
            typeof hint === "string"
              ? hint
              : hint.map((h) => `[${h}]`).join(" "),
        }),
    ...(names?.length ? { arguments: names.map((name) => ({ name })) } : {}),
    ...(paths?.length ? { paths } : {}),
    ...(tools ? { allowedTools: tools } : {}),
  };
}

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Problems with a skill; empty when it is good. */
export function checkSkill(s: SkillInput): string[] {
  const out: string[] = [];
  if (!NAME.test(s.name) || s.name.length > skillLimits.name)
    out.push(
      `name ${JSON.stringify(s.name)}: lowercase words joined by "-", at most ${skillLimits.name} characters`,
    );
  const d = s.description.trim();
  if (!d || d.length > skillLimits.description || /\n/.test(d))
    out.push(
      `description: one line of 1 to ${skillLimits.description} characters`,
    );
  const more = s.frontmatter ?? "";
  if (
    more
      .split(/\r?\n/)
      .some((l) => /^---\s*$/.test(l) || /^(name|description):/.test(l))
  )
    out.push("frontmatter: only the other keys, and no line that ends it");
  if (termsOf(s).invocation === null)
    out.push("neither the model nor a person may use it");
  const files = Object.keys(s.files ?? {});
  if (files.length > skillLimits.files)
    out.push(`at most ${skillLimits.files} files`);
  for (const p of files)
    if (!safePath(p) || p === "SKILL.md")
      out.push(`file ${JSON.stringify(p)}: a relative path inside the skill`);
  let bytes = utf8(s.body) + utf8(more);
  for (const v of Object.values(s.files ?? {}))
    bytes += typeof v === "string" ? utf8(v) : v.byteLength;
  if (bytes > skillLimits.bytes)
    out.push(`at most ${skillLimits.bytes} bytes in all`);
  return out;
}

const utf8 = (s: string) => new TextEncoder().encode(s).byteLength;

function safePath(p: string): boolean {
  if (!p || p.startsWith("/") || p.includes("\\") || /^[a-z]:/i.test(p))
    return false;
  return p.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

/** A skill as checked and hashed; throws on what `checkSkill` finds. */
export function skillDoc(s: SkillInput): SkillDoc {
  const problems = checkSkill(s);
  if (problems.length)
    throw new Error(`skill ${s.name}: ${problems.join("; ")}`);
  const files = Object.entries(s.files ?? {}).sort(([a], [b]) =>
    a < b ? -1 : 1,
  );
  const hash = hashKey(
    JSON.stringify([
      s.name,
      s.description.trim(),
      s.body,
      files.map(([p, v]) => [p, typeof v === "string" ? v : b64(v)]),
      ...(s.frontmatter?.trim() ? [s.frontmatter] : []),
    ]),
  );
  return {
    name: s.name,
    description: s.description.trim(),
    body: s.body,
    ...(s.frontmatter?.trim() ? { frontmatter: s.frontmatter } : {}),
    ...(files.length ? { files: Object.fromEntries(files) } : {}),
    ...(termsOf(s) as SkillTerms),
    hash,
  };
}

/** What `list` says of a skill. */
export function skillMeta(d: SkillMeta): SkillMeta {
  const { name, description, hash } = d;
  const { invocation, argumentHint, paths, allowedTools } = d;
  return {
    name,
    description,
    hash,
    ...(invocation ? { invocation } : {}),
    ...(argumentHint === undefined ? {} : { argumentHint }),
    ...(d.arguments ? { arguments: d.arguments } : {}),
    ...(paths ? { paths } : {}),
    ...(allowedTools ? { allowedTools } : {}),
  };
}

/** Whether the model may use a skill by itself, and whether a person may ask for it. */
export const forModel = (m: SkillTerms) => m.invocation !== "user";
export const forPerson = (m: SkillTerms) => m.invocation !== "model";

/** `SKILL.md`'s text: frontmatter, then the body. */
export function skillMd(
  s: Pick<SkillInput, "name" | "description" | "body" | "frontmatter">,
) {
  const more = s.frontmatter?.trim() ? `${s.frontmatter.trimEnd()}\n` : "";
  return `---\nname: ${s.name}\ndescription: ${JSON.stringify(s.description.trim())}\n${more}---\n\n${s.body.replace(/^\n+/, "")}`;
}

/** Keys by which a runtime would do more because a skill says so: `allowed-tools` approves tools beforehand, `hooks` runs commands. */
const WIDENING = ["allowed-tools", "hooks"];

/**
 * A skill as it is put where a runtime finds skills itself. Its frontmatter
 * goes as it was written, so that the runtime reads its own keys, with two
 * exceptions, both because a skill grants nothing:
 *
 * - keys that would have the runtime allow or run something are left out;
 * - one that only a person may ask for says so in every form there is, since
 *   a runtime reads only its own.
 */
export function nativeSkill(d: SkillDoc): SkillDoc {
  const { frontmatter: _, ...rest } = d;
  let more = without(d.frontmatter ?? "", WIDENING);
  let files = d.files;
  if (!forModel(d)) {
    const key = "disable-model-invocation";
    if (!isTrue(fieldValue(fieldsOf(more), key)))
      more = `${without(more, [key])}\n${key}: true`.trimStart();
    const codex = files?.[CODEX];
    files = {
      ...files,
      [CODEX]: sayOnlyByName(typeof codex === "string" ? codex : ""),
    };
  }
  return {
    ...rest,
    ...(more.trim() ? { frontmatter: more } : {}),
    ...(files ? { files } : {}),
  };
}

/** A `SKILL.md`'s name, description and body; null without frontmatter. Other keys are kept as written in `frontmatter`, and one by one in `extra`. */
export function parseSkillMd(text: string): {
  name: string;
  description: string;
  body: string;
  frontmatter?: string;
  extra: Record<string, string>;
} | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return null;
  const fields: Record<string, string> = {};
  let key: string | null = null;
  for (const line of (m[1] ?? "").split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (kv) {
      key = kv[1] as string;
      fields[key] = unquote((kv[2] ?? "").trim());
    } else if (key && /^\s+\S/.test(line)) {
      // A folded continuation of the last value.
      const prev = fields[key] ?? "";
      fields[key] =
        `${prev && !/^[>|][+-]?\d?$/.test(prev) ? `${prev} ` : ""}${line.trim()}`;
    }
  }
  const { name, description, ...extra } = fields;
  if (!name || !description) return null;
  const more = without(m[1] ?? "", ["name", "description"]);
  return {
    name,
    description,
    body: text.slice(m[0].length).replace(/^\r?\n/, ""),
    ...(more ? { frontmatter: more } : {}),
    extra,
  };
}

function unquote(v: string): string {
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    try {
      return JSON.parse(v) as string;
    } catch {
      return v.slice(1, -1);
    }
  }
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'"))
    return v.slice(1, -1).replace(/''/g, "'");
  return v;
}

/** Skills written in code. Checked at once. */
export function inlineSkills(skills: readonly SkillInput[]): SkillSource {
  const docs = new Map<string, SkillDoc>();
  for (const s of skills) {
    const d = skillDoc(s);
    if (docs.has(d.name)) throw new Error(`two skills are named ${d.name}`);
    docs.set(d.name, d);
  }
  return {
    list: async () => [...docs.values()].map(skillMeta),
    read: async (name) => docs.get(name) ?? null,
  };
}

interface Stored {
  description: string;
  body: string;
  frontmatter?: string;
  files?: Record<string, string | { b64: string }>;
  hash: string;
}

const isStored = (v: unknown): v is Stored =>
  isObject(v) &&
  isString(v.description) &&
  isString(v.body) &&
  isString(v.hash) &&
  (v.frontmatter === undefined || isString(v.frontmatter)) &&
  (v.files === undefined || isObject(v.files));

/**
 * Skills in a key-value store, `skill/<name>` each. `base` is checked in the
 * same step as the skill is written, so of two edits of one version one is
 * refused, whichever processes they come from. (An earlier version also kept
 * an `index` of them; it is not read, and removed with the next change.)
 */
export function kvSkills(kv: KeyValue): SkillStore {
  checkKv(kv);
  const at = (name: string) => `skill/${keySegment(name)}`;
  let indexed = true;
  const forgetIndex = async () => {
    if (indexed) await kv.put("index", undefined);
    indexed = false;
  };
  return {
    async list() {
      const out: SkillMeta[] = [];
      for (const { key, value } of await kv.list("skill/"))
        if (isStored(value))
          out.push(
            skillMeta({
              ...(termsOf(value) as SkillTerms),
              name: segmentName(key.slice("skill/".length)),
              description: value.description,
              hash: value.hash,
            }),
          );
      return out.sort((a, b) => (a.name < b.name ? -1 : 1));
    },
    async read(name) {
      const s = await kv.get(at(name));
      if (!isStored(s)) return null;
      const files = s.files
        ? Object.fromEntries(
            Object.entries(s.files).map(([p, v]) => [
              p,
              typeof v === "string" ? v : unb64(v.b64),
            ]),
          )
        : undefined;
      const own = {
        name,
        description: s.description,
        body: s.body,
        ...(s.frontmatter ? { frontmatter: s.frontmatter } : {}),
        ...(files ? { files } : {}),
      };
      return { ...own, ...(termsOf(own) as SkillTerms), hash: s.hash };
    },
    async put(skill, o = {}) {
      const d = skillDoc(skill);
      const stored: Stored = {
        description: d.description,
        body: d.body,
        hash: d.hash,
        ...(d.frontmatter ? { frontmatter: d.frontmatter } : {}),
        ...(d.files
          ? {
              files: Object.fromEntries(
                Object.entries(d.files).map(([p, v]) => [
                  p,
                  typeof v === "string" ? v : { b64: b64(v) },
                ]),
              ),
            }
          : {}),
      };
      await kv.update(at(d.name), (v) => {
        const current = isStored(v) ? v.hash : null;
        if (o.base !== undefined && o.base !== current)
          throw new SkillConflict(d.name, current);
        return stored;
      });
      await forgetIndex();
      return skillMeta(d);
    },
    async remove(name) {
      await kv.put(at(name), undefined);
      await forgetIndex();
    },
  };
}

/**
 * Several sources as one. `prefix` names a source's skills `<prefix>-<name>`
 * (an outside plugin's, so they cannot take another's name). Two skills
 * with one name fail `list`, but for a `live` source's: of these the first
 * has it.
 */
export function combineSkills(
  parts: readonly { source: SkillSource; prefix?: string }[],
): SkillSource {
  const named = (p: { prefix?: string }, name: string) =>
    p.prefix ? `${p.prefix}-${name}` : name;
  const all = async () => {
    const out = new Map<
      string,
      { meta: SkillMeta; part: number; own: string }
    >();
    for (const [i, p] of parts.entries())
      for (const m of await p.source.list()) {
        const name = named(p, m.name);
        if (out.has(name)) {
          // What a server lists may change at any time: no agent fails for it.
          if (p.source.live) continue;
          throw new Error(`two skills are named ${name}`);
        }
        out.set(name, { meta: { ...m, name }, part: i, own: m.name });
      }
    return out;
  };
  return {
    ...(parts.length && parts.every((p) => p.source.live)
      ? { live: true as const }
      : {}),
    list: async () => [...(await all()).values()].map((x) => x.meta),
    async read(name, args) {
      const hit = (await all()).get(name);
      if (!hit) return null;
      const d = await parts[hit.part]?.source.read(hit.own, args);
      return d ? { ...d, name } : null;
    },
  };
}

/** One hash for a set of skills: changes when any of them does. */
export const skillsHash = (list: readonly SkillMeta[]) =>
  hashKey(
    JSON.stringify(
      [...list]
        .sort((a, b) => (a.name < b.name ? -1 : 1))
        .map((m) => [m.name, m.hash]),
    ),
  );

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function unb64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
