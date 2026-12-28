/**
 * Builds, checks and publishes the repository as one npm package.
 *
 * The workspace packages under `packages/` stay separate in the repository;
 * they are published together as one package whose identity (name, version,
 * description) is the root `package.json`. Each workspace package becomes a
 * subpath of it: `@rien7/agent-kit` -> `@rien7/agent/kit`,
 * `@rien7/agent-kit/crew` -> `@rien7/agent/kit/crew`.
 *
 * One `tsc` program compiles every `src/`; the output is staged in
 * `.release/node_modules/<name>` with imports between workspace packages
 * rewritten to relative paths, so the published files only name the package's
 * own files, Node built-ins and declared externals. Externals that any
 * workspace package peers on are optional peers of the published package:
 * each is needed only by the subpaths that import it.
 *
 *   bun scripts/release.ts pack                  build and stage the package
 *   bun scripts/release.ts verify                pack, then load and type-check every export as a consumer
 *   bun scripts/release.ts publish [--dry-run] [--git-tag]
 *                                                verify, then publish the version if npm does not have it
 *
 * A version of `0.0.0` means never released: staged and verified, not
 * published. Publishing goes through `npm publish`, so it authenticates
 * however npm does: trusted publishing (OIDC) in GitHub Actions, the
 * logged-in user locally.
 */

import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, posix } from "node:path";
import ts from "typescript";

const ROOT = join(import.meta.dir, "..");
const OUT = join(ROOT, ".release");
const BUILD = join(OUT, "build");
const STAGE = join(OUT, "node_modules");
const REGISTRY = "https://registry.npmjs.org";

/** The version the package keeps until its first release. */
export const UNRELEASED = "0.0.0";

type Deps = Record<string, string>;

export interface Manifest {
  name: string;
  version: string;
  exports?: Record<string, unknown>;
  dependencies?: Deps;
  peerDependencies?: Deps;
  optionalDependencies?: Deps;
  [field: string]: unknown;
}

export interface Pkg {
  /** Directory name under `packages/`. */
  dir: string;
  json: Manifest;
}

/** One export of a workspace package, as it is published. */
export interface Entry {
  /** What workspace code imports: `@rien7/agent-kit/crew`. */
  specifier: string;
  /** The published subpath: `./kit/crew`. */
  key: string;
  /** The file under `dist/`, without extension: `kit/plugins/crew`. */
  file: string;
}

const SOURCE = /^\.\/src\/(.+)\.ts$/;

/** The subpath a workspace package is published under: `@rien7/agent-kit` -> `kit`. */
export function subpath(name: string, root: string): string {
  const prefix = `${root}-`;
  if (!name.startsWith(prefix) || name.length === prefix.length)
    throw new Error(
      `${name}: workspace packages must be named ${prefix}<name>`,
    );
  return name.slice(prefix.length);
}

/** Every export of every workspace package, as published under `root`. */
export function entries(pkgs: readonly Pkg[], root: string): Entry[] {
  const out: Entry[] = [];
  const keys = new Set<string>();
  for (const p of [...pkgs].sort((a, b) => a.dir.localeCompare(b.dir))) {
    const sub = subpath(p.json.name, root);
    const exports = Object.entries(p.json.exports ?? {});
    if (exports.length === 0) throw new Error(`${p.json.name}: no exports`);
    for (const [key, target] of exports) {
      const m = typeof target === "string" ? SOURCE.exec(target) : null;
      if (!m || (key !== "." && !key.startsWith("./")))
        throw new Error(
          `${p.json.name}: export "${key}" must point at a file under ./src/ ending in .ts`,
        );
      const rest = key === "." ? "" : key.slice(1);
      const published = `./${sub}${rest}`;
      if (keys.has(published))
        throw new Error(`${published} is exported twice`);
      keys.add(published);
      out.push({
        specifier: `${p.json.name}${rest}`,
        key: published,
        file: `${sub}/${m[1]}`,
      });
    }
  }
  return out;
}

/**
 * Merges one kind of external range across packages. Siblings (named
 * `<root>-…`) are internal and drop out; one the workspace lacks throws, as do
 * two different ranges for one external.
 */
function merge(pkgs: readonly Pkg[], field: string, root: string) {
  const siblings = new Set(pkgs.map((p) => p.json.name));
  const out: Deps = {};
  for (const p of pkgs)
    for (const [dep, range] of Object.entries(
      (p.json[field] as Deps | undefined) ?? {},
    )) {
      if (dep.startsWith(`${root}-`)) {
        if (!siblings.has(dep))
          throw new Error(
            `${p.json.name} needs ${dep}, which is not a workspace package`,
          );
        continue;
      }
      if (out[dep] !== undefined && out[dep] !== range)
        throw new Error(
          `${dep} is "${out[dep]}" in one package and "${range}" in ${p.json.name}; use one range`,
        );
      out[dep] = range;
    }
  return Object.fromEntries(
    Object.entries(out).sort(([a], [b]) => a.localeCompare(b)),
  );
}

/**
 * The manifest the package is published with: the root's identity, an
 * export per workspace export (types first), externals merged (peers all
 * optional), public access, and nothing that only matters in the repository.
 */
export function manifest(root: Manifest, pkgs: readonly Pkg[]): Manifest {
  const out: Manifest = { name: root.name, version: root.version };
  for (const f of ["description", "keywords", "license", "author"])
    if (root[f] !== undefined) out[f] = root[f];
  out.type = "module";
  if (root.repository !== undefined) out.repository = root.repository;
  out.exports = Object.fromEntries(
    entries(pkgs, root.name).map((e) => [
      e.key,
      { types: `./dist/${e.file}.d.ts`, default: `./dist/${e.file}.js` },
    ]),
  );
  for (const p of pkgs)
    if (Object.keys(p.json.optionalDependencies ?? {}).length)
      throw new Error(
        `${p.json.name}: optionalDependencies are not supported; use an optional peer`,
      );
  const dependencies = merge(pkgs, "dependencies", root.name);
  const peers = merge(pkgs, "peerDependencies", root.name);
  for (const dep of Object.keys(peers))
    if (dependencies[dep] !== undefined)
      throw new Error(`${dep} is both a dependency and a peer`);
  if (Object.keys(dependencies).length) out.dependencies = dependencies;
  if (Object.keys(peers).length) {
    out.peerDependencies = peers;
    out.peerDependenciesMeta = Object.fromEntries(
      Object.keys(peers).map((d) => [d, { optional: true }]),
    );
  }
  out.publishConfig = { access: "public" };
  return out;
}

const SPECIFIER = /(\b(?:from|import)\s*\(?\s*)(["'])([^"'\n]+)\2/g;

/**
 * A built file's imports as published: workspace packages become relative
 * paths to their files under `dist/`, relative `.ts` specifiers (tsc leaves
 * them in declarations) become `.js`. `from` is the file's path under
 * `dist/`. A workspace import with no matching export throws.
 */
export function rewriteImports(
  text: string,
  from: string,
  bySpecifier: ReadonlyMap<string, Entry>,
  root: string,
): string {
  return text.replace(
    SPECIFIER,
    (all, lead: string, q: string, spec: string) => {
      if (spec.startsWith(".")) {
        const js = spec.replace(/(?<!\.d)\.ts$/, ".js");
        return `${lead}${q}${js}${q}`;
      }
      if (!spec.startsWith(`${root}-`)) return all;
      const entry = bySpecifier.get(spec);
      if (!entry)
        throw new Error(
          `${from} imports ${spec}, which no workspace package exports`,
        );
      let rel = posix.relative(posix.dirname(from), `${entry.file}.js`);
      if (!rel.startsWith(".")) rel = `./${rel}`;
      return `${lead}${q}${rel}${q}`;
    },
  );
}

/** The package a bare specifier names (`@a/b/c` -> `@a/b`), or null for relative and `node:` ones. */
export function packageOf(specifier: string): string | null {
  if (specifier.startsWith(".") || specifier.startsWith("node:")) return null;
  const parts = specifier.split("/");
  return specifier.startsWith("@")
    ? parts.slice(0, 2).join("/")
    : (parts[0] ?? null);
}

/** Packages the published files import that the manifest does not declare. */
export function undeclared(json: Manifest, specifiers: Iterable<string>) {
  const declared = new Set([
    json.name,
    ...Object.keys(json.dependencies ?? {}),
    ...Object.keys(json.peerDependencies ?? {}),
  ]);
  const out = new Set<string>();
  for (const s of specifiers) {
    const p = packageOf(s);
    if (p && !declared.has(p)) out.add(p);
  }
  return [...out].sort();
}

/** The dist-tag a version goes out under: prereleases stay off `latest`. */
export function distTag(version: string): string {
  return version.includes("-") ? "next" : "latest";
}

/** Whether a version should go out: released, and not on npm yet. */
export function due(version: string, published: ReadonlySet<string>): boolean {
  return version !== UNRELEASED && !published.has(version);
}

// ---------------------------------------------------------------- shell

const readJson = (file: string) => JSON.parse(readFileSync(file, "utf8"));

export function readRoot(): Manifest {
  return readJson(join(ROOT, "package.json")) as Manifest;
}

export function readPackages(): Pkg[] {
  return readdirSync(join(ROOT, "packages"))
    .filter((dir) => existsSync(join(ROOT, "packages", dir, "package.json")))
    .map((dir) => ({
      dir,
      json: readJson(join(ROOT, "packages", dir, "package.json")) as Manifest,
    }));
}

const stageDir = (root: Manifest) => join(STAGE, ...root.name.split("/"));

function files(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name));
}

function run(cmd: string, args: string[], cwd = ROOT) {
  execFileSync(cmd, args, { cwd, stdio: "inherit" });
}

function pack(root: Manifest, pkgs: readonly Pkg[]) {
  rmSync(OUT, { recursive: true, force: true });
  run(join(ROOT, "node_modules", ".bin", "tsc"), ["-p", "tsconfig.build.json"]);
  const json = manifest(root, pkgs);
  const all = entries(pkgs, root.name);
  const bySpecifier = new Map(all.map((e) => [e.specifier, e]));
  const dir = stageDir(root);
  const dist = join(dir, "dist");
  for (const p of pkgs)
    cpSync(
      join(BUILD, p.dir, "src"),
      join(dist, subpath(p.json.name, root.name)),
      { recursive: true },
    );
  rmSync(BUILD, { recursive: true, force: true });
  const imports: string[] = [];
  for (const f of files(dist)) {
    const from = posix.relative(
      dist.replaceAll("\\", "/"),
      f.replaceAll("\\", "/"),
    );
    const text = rewriteImports(
      readFileSync(f, "utf8"),
      from,
      bySpecifier,
      root.name,
    );
    writeFileSync(f, text);
    for (const i of ts.preProcessFile(text, true, true).importedFiles)
      imports.push(i.fileName);
  }
  const missing = undeclared(json, imports);
  if (missing.length)
    throw new Error(`the build imports undeclared ${missing.join(", ")}`);
  for (const e of all)
    for (const ext of [".js", ".d.ts"])
      if (!existsSync(join(dist, `${e.file}${ext}`)))
        throw new Error(`${e.key}: dist/${e.file}${ext} was not built`);
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify(json, null, 2)}\n`,
  );
  cpSync(join(ROOT, "LICENSE"), join(dir, "LICENSE"));
  cpSync(join(ROOT, "README.md"), join(dir, "README.md"));
  console.log(
    `staged ${json.name}@${json.version} (${all.length} exports) in ${dir}`,
  );
}

/**
 * Links the package's externals into `.release/node_modules` from wherever
 * the workspace installed them, as an installer would place them beside it.
 */
function linkExternals(json: Manifest, pkgs: readonly Pkg[]) {
  const deps = [
    ...Object.keys(json.dependencies ?? {}),
    ...Object.keys(json.peerDependencies ?? {}),
  ];
  for (const dep of deps) {
    const link = join(STAGE, ...dep.split("/"));
    if (existsSync(link)) continue;
    const found = [...pkgs.map((p) => join(ROOT, "packages", p.dir)), ROOT]
      .map((d) => join(d, "node_modules", ...dep.split("/")))
      .find((d) => existsSync(d));
    if (!found) continue; // nobody installed it: loading its subpath fails below
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(realpathSync(found), link, "dir");
  }
}

function verify(root: Manifest, pkgs: readonly Pkg[]) {
  const json = manifest(root, pkgs);
  const specs = Object.keys(json.exports ?? {}).map(
    (k) => `${json.name}${k.slice(1)}`,
  );
  linkExternals(json, pkgs);
  // Load: Node resolves the package and its externals from
  // .release/node_modules, the way an install lays them out.
  writeFileSync(
    join(OUT, "load.mjs"),
    `${specs.map((s) => `await import(${JSON.stringify(s)});`).join("\n")}\n`,
  );
  run("node", [join(OUT, "load.mjs")]);
  // Types: a consumer on Node's module resolution, declarations checked too.
  writeFileSync(
    join(OUT, "consumer.ts"),
    `${specs.map((s, i) => `import * as m${i} from ${JSON.stringify(s)};`).join("\n")}\nexport { ${specs.map((_, i) => `m${i}`).join(", ")} };\n`,
  );
  writeFileSync(
    join(OUT, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        noEmit: true,
        skipLibCheck: false,
        types: ["bun"],
      },
      files: ["consumer.ts"],
    }),
  );
  writeFileSync(join(OUT, "package.json"), '{ "type": "module" }\n');
  let output = "";
  try {
    execFileSync(join(ROOT, "node_modules", ".bin", "tsc"), ["-p", "."], {
      cwd: OUT,
      encoding: "utf8",
    });
  } catch (e) {
    output = String((e as { stdout?: string }).stdout ?? e);
  }
  // Only our declarations and the consumer count: third-party declarations
  // (runtime type packages among them) disagree with each other.
  const own = `node_modules/${json.name}/`.replaceAll("/", "[\\\\/]");
  const ours = output
    .split("\n")
    .filter((l) => new RegExp(`^(consumer\\.ts|${own})`).test(l));
  if (ours.length) {
    console.error(ours.join("\n"));
    throw new Error("published declarations do not type-check for a consumer");
  }
  console.log(`verified ${specs.length} exports under Node (load and types)`);
}

async function publishedVersions(name: string): Promise<Set<string>> {
  const res = await fetch(`${REGISTRY}/${name.replace("/", "%2f")}`, {
    headers: { accept: "application/vnd.npm.install-v1+json" },
  });
  if (res.status === 404) return new Set();
  if (!res.ok) throw new Error(`${name}: registry answered ${res.status}`);
  const body = (await res.json()) as { versions?: Record<string, unknown> };
  return new Set(Object.keys(body.versions ?? {}));
}

async function publish(root: Manifest, flags: Set<string>) {
  const { name, version } = root;
  if (version === UNRELEASED) {
    console.log(`nothing to publish: ${name} is at ${UNRELEASED} (unreleased)`);
    return;
  }
  if (!due(version, await publishedVersions(name))) {
    console.log(`nothing to publish: ${name}@${version} is on npm`);
    return;
  }
  const dryRun = flags.has("--dry-run");
  console.log(`publishing ${name}@${version}${dryRun ? " (dry run)" : ""}`);
  const args = ["publish", stageDir(root), "--tag", distTag(version)];
  if (dryRun) args.push("--dry-run");
  run("npm", args);
  if (!dryRun && flags.has("--git-tag")) {
    run("git", ["tag", `v${version}`]);
    run("git", ["push", "origin", `refs/tags/v${version}`]);
  }
}

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  const flags = new Set(rest);
  const root = readRoot();
  const pkgs = readPackages();
  if (command === "pack") pack(root, pkgs);
  else if (command === "verify") {
    pack(root, pkgs);
    verify(root, pkgs);
  } else if (command === "publish") {
    pack(root, pkgs);
    verify(root, pkgs);
    await publish(root, flags);
  } else {
    console.error(
      "usage: bun scripts/release.ts pack | verify | publish [--dry-run] [--git-tag]",
    );
    process.exit(1);
  }
}
