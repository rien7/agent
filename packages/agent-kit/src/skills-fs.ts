/**
 * Skills on disk, in the common layout: one folder per skill with
 * `SKILL.md` and its files.
 *
 * - `dirSkills(dir)`: a source over such a directory (a host's, an outside
 *   plugin's `skills/`). Edits show: each use looks at the files' sizes and
 *   times, and reads again only a folder that changed.
 * - `writeSkills(dir, skills)`: puts skills where a runtime finds them
 *   itself. Only what it wrote is ever changed or removed: a manifest
 *   (`.agent-skills.json`) records it; a folder of someone else's with the
 *   same name is left alone and reported. Their frontmatter goes along, but
 *   for what would have the runtime allow or run something (`nativeSkill`).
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
  nativeSkill,
  parseSkillMd,
  type SkillDoc,
  type SkillSource,
  skillDoc,
  skillLimits,
  skillMd,
  skillMeta,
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
    ...(parsed.frontmatter ? { frontmatter: parsed.frontmatter } : {}),
    ...(Object.keys(files).length ? { files } : {}),
  });
}

/** A folder's files as they stand (names, sizes, times): it changed if this did. */
async function signatureOf(folder: string): Promise<string> {
  const parts: string[] = [];
  const walk = async (d: string) => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      if (e.name.startsWith(".")) continue;
      const path = join(d, e.name);
      if (e.isDirectory()) await walk(path);
      else if (e.isFile()) {
        const s = await stat(path);
        parts.push(`${relative(folder, path)}:${s.size}:${s.mtimeMs}`);
      }
    }
  };
  await walk(folder);
  return parts.sort().join("\n");
}

/**
 * The skills under `dir` (each `<dir>/<folder>/SKILL.md`). A folder whose
 * skill does not parse or check is skipped and reported (`onSkip`).
 */
export function dirSkills(
  dir: string,
  o: { onSkip?: (folder: string, reason: string) => void } = {},
): SkillSource {
  /** Each folder as last read, by its signature. */
  const cache = new Map<string, { sig: string; doc: SkillDoc | null }>();
  /** Which folder each skill was in at the last `list`. */
  let folders = new Map<string, string>();
  /** A folder's skill, read again only when its files changed. */
  const folderSkill = async (folder: string): Promise<SkillDoc | null> => {
    const path = join(dir, folder);
    const sig = await signatureOf(path);
    const had = cache.get(folder);
    if (had?.sig === sig) return had.doc;
    const doc = await readSkill(path);
    cache.set(folder, { sig, doc });
    if (!doc) o.onSkip?.(folder, "no SKILL.md with a name and description");
    return doc;
  };
  const load = async () => {
    const out = new Map<string, SkillDoc>();
    const where = new Map<string, string>();
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const present = new Set<string>();
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".")) continue;
      present.add(e.name);
      try {
        const d = await folderSkill(e.name);
        if (!d) continue;
        if (out.has(d.name))
          o.onSkip?.(e.name, `another folder has skill ${d.name}`);
        else {
          out.set(d.name, d);
          where.set(d.name, e.name);
        }
      } catch (err) {
        cache.delete(e.name);
        o.onSkip?.(e.name, err instanceof Error ? err.message : String(err));
      }
    }
    for (const f of cache.keys()) if (!present.has(f)) cache.delete(f);
    folders = where;
    return out;
  };
  return {
    list: async () => [...(await load()).values()].map(skillMeta),
    async read(name) {
      // Its own folder, if it is still that skill; else everything again.
      const folder = folders.get(name);
      if (folder) {
        const d = await folderSkill(folder).catch(() => null);
        if (d?.name === name) return d;
      }
      return (await load()).get(name) ?? null;
    },
  };
}

export const SKILLS_MANIFEST = ".agent-skills.json";

export interface WriteSkillsResult {
  written: string[];
  removed: string[];
  /** Folders that are not ours: left as they are, so those skills did not go in. */
  skipped: string[];
}

/** Part of what the manifest keeps of each: another way of writing them writes them again. */
const FORM = "2";

/**
 * Make `dir` hold exactly `skills` among the folders this has written there,
 * each as a runtime is to read it (`nativeSkill`).
 */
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
  for (const own of skills) {
    const s = nativeSkill(own);
    const is = `${FORM}:${s.hash}`;
    const folder = join(dir, s.name);
    const exists = await stat(folder).then(
      () => true,
      () => false,
    );
    if (exists && ours[s.name] === undefined) {
      out.skipped.push(s.name);
      continue;
    }
    if (exists && ours[s.name] === is) continue;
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
    ours[s.name] = is;
    out.written.push(s.name);
  }
  if (out.written.length || out.removed.length || !before.skills)
    await writeFile(
      manifestPath,
      `${JSON.stringify({ skills: ours }, null, 2)}\n`,
    );
  return out;
}
