/**
 * Skills on disk, in the common layout: one folder per skill with
 * `SKILL.md` and its files.
 *
 * - `dirSkills(dir)`: a source over such a directory (a host's, an outside
 *   plugin's `skills/`). Read again on every `list`, so edits show.
 * - `writeSkills(dir, skills)`: puts skills where a runtime finds them
 *   itself. Only what it wrote is ever changed or removed: a manifest
 *   (`.agent-skills.json`) records it; a folder of someone else's with the
 *   same name is left alone and reported.
 */

import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join, relative, sep } from "node:path";
import {
  parseSkillMd,
  type SkillDoc,
  type SkillMeta,
  type SkillSource,
  skillDoc,
  skillLimits,
  skillMd,
} from "./skills.ts";

const TEXT =
  /\.(md|txt|json|ya?ml|toml|csv|tsv|xml|html?|css|js|mjs|cjs|ts|tsx|jsx|py|sh|rb|go|rs|java|kt|swift|sql|ini|cfg|conf)$/i;

async function readSkill(folder: string): Promise<SkillDoc | null> {
  const md = await readFile(join(folder, "SKILL.md"), "utf8").catch(() => null);
  if (md === null) return null;
  const parsed = parseSkillMd(md);
  if (!parsed) return null;
  const files: Record<string, string | Uint8Array> = {};
  let count = 0;
  const walk = async (dir: string) => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (e.name.startsWith(".")) continue;
      const path = join(dir, e.name);
      if (e.isDirectory()) await walk(path);
      else if (e.isFile()) {
        const rel = relative(folder, path).split(sep).join("/");
        if (rel === "SKILL.md") continue;
        if (++count > skillLimits.files) return;
        const bytes = await readFile(path);
        files[rel] = TEXT.test(rel)
          ? bytes.toString("utf8")
          : new Uint8Array(bytes);
      }
    }
  };
  await walk(folder);
  return skillDoc({
    name: parsed.name,
    description: parsed.description,
    body: parsed.body,
    ...(Object.keys(files).length ? { files } : {}),
  });
}

/**
 * The skills under `dir` (each `<dir>/<folder>/SKILL.md`). A folder whose
 * skill does not parse or check is skipped and reported (`onSkip`).
 */
export function dirSkills(
  dir: string,
  o: { onSkip?: (folder: string, reason: string) => void } = {},
): SkillSource {
  const load = async () => {
    const out = new Map<string, SkillDoc>();
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".")) continue;
      try {
        const d = await readSkill(join(dir, e.name));
        if (!d) o.onSkip?.(e.name, "no SKILL.md with a name and description");
        else if (out.has(d.name))
          o.onSkip?.(e.name, `another folder has skill ${d.name}`);
        else out.set(d.name, d);
      } catch (err) {
        o.onSkip?.(e.name, err instanceof Error ? err.message : String(err));
      }
    }
    return out;
  };
  return {
    list: async () =>
      [...(await load()).values()].map(
        (d): SkillMeta => ({
          name: d.name,
          description: d.description,
          hash: d.hash,
        }),
      ),
    read: async (name) => (await load()).get(name) ?? null,
  };
}

export const SKILLS_MANIFEST = ".agent-skills.json";

export interface WriteSkillsResult {
  written: string[];
  removed: string[];
  /** Folders that are not ours: left as they are, so those skills did not go in. */
  skipped: string[];
}

/** Make `dir` hold exactly `skills` among the folders this has written there. */
export async function writeSkills(
  dir: string,
  skills: readonly SkillDoc[],
): Promise<WriteSkillsResult> {
  await mkdir(dir, { recursive: true });
  const manifestPath = join(dir, SKILLS_MANIFEST);
  const before = (await readFile(manifestPath, "utf8")
    .then((t) => JSON.parse(t) as { skills?: Record<string, string> })
    .catch(() => ({}))) as { skills?: Record<string, string> };
  const ours = { ...(before.skills ?? {}) };
  const out: WriteSkillsResult = { written: [], removed: [], skipped: [] };
  const want = new Map(skills.map((s) => [s.name, s]));
  for (const name of Object.keys(ours))
    if (!want.has(name)) {
      await rm(join(dir, name), { recursive: true, force: true });
      delete ours[name];
      out.removed.push(name);
    }
  for (const s of skills) {
    const folder = join(dir, s.name);
    const exists = await stat(folder).then(
      () => true,
      () => false,
    );
    if (exists && ours[s.name] === undefined) {
      out.skipped.push(s.name);
      continue;
    }
    if (exists && ours[s.name] === s.hash) continue;
    // Written beside it, then swapped in: a reader never sees half a skill.
    const tmp = join(dir, `.${s.name}.${process.pid}.tmp`);
    await rm(tmp, { recursive: true, force: true });
    await mkdir(tmp, { recursive: true });
    await writeFile(join(tmp, "SKILL.md"), skillMd(s));
    for (const [p, v] of Object.entries(s.files ?? {})) {
      const path = join(tmp, ...p.split("/"));
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, v);
    }
    await rm(folder, { recursive: true, force: true });
    await rename(tmp, folder);
    ours[s.name] = s.hash;
    out.written.push(s.name);
  }
  if (out.written.length || out.removed.length || !before.skills)
    await writeFile(
      manifestPath,
      `${JSON.stringify({ skills: ours }, null, 2)}\n`,
    );
  return out;
}
