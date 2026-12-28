import { describe, expect, test } from "bun:test";
import {
  distTag,
  due,
  entries,
  type Manifest,
  manifest,
  type Pkg,
  packageOf,
  readPackages,
  readRoot,
  rewriteImports,
  subpath,
  UNRELEASED,
  undeclared,
} from "../scripts/release.ts";

const ROOT = "@x/agent";
const root: Manifest = {
  name: ROOT,
  version: "1.2.0",
  private: true,
  description: "kept",
  license: "MIT",
  repository: { type: "git", url: "git+https://example.test/x/agent.git" },
  workspaces: ["packages/*"],
  scripts: { check: "x" },
  devDependencies: { typescript: "5" },
};
const pkg = (dir: string, json: Partial<Manifest> = {}): Pkg => ({
  dir,
  json: {
    name: `${ROOT}-${dir}`,
    version: UNRELEASED,
    exports: { ".": "./src/index.ts" },
    ...json,
  },
});

test("a workspace package is published under its name past the root's", () => {
  expect(subpath("@x/agent-kit", ROOT)).toBe("kit");
  expect(() => subpath("@x/other", ROOT)).toThrow(/must be named @x\/agent-/);
  expect(() => subpath("@x/agent-", ROOT)).toThrow(/must be named/);
});

describe("entries", () => {
  test("every export maps to a subpath and a file under dist", () => {
    const kit = pkg("kit", {
      exports: { ".": "./src/index.ts", "./crew": "./src/plugins/crew.ts" },
    });
    expect(entries([kit], ROOT)).toEqual([
      { specifier: "@x/agent-kit", key: "./kit", file: "kit/index" },
      {
        specifier: "@x/agent-kit/crew",
        key: "./kit/crew",
        file: "kit/plugins/crew",
      },
    ]);
  });

  test("exports that are not source files, missing or clashing, throw", () => {
    expect(() =>
      entries([pkg("a", { exports: { ".": "./dist/a.js" } })], ROOT),
    ).toThrow(/must point at a file under/);
    expect(() =>
      entries([pkg("a", { exports: { ".": { import: "./src/a.ts" } } })], ROOT),
    ).toThrow(/must point at a file under/);
    expect(() => entries([pkg("a", { exports: {} })], ROOT)).toThrow(
      /no exports/,
    );
    const a = pkg("a", { exports: { "./b": "./src/b.ts" } });
    const ab = pkg("a-b", { name: `${ROOT}-a/b` });
    expect(() => entries([a, ab], ROOT)).toThrow(/exported twice/);
  });
});

describe("manifest", () => {
  const kit = pkg("kit", {
    exports: { ".": "./src/index.ts", "./crew": "./src/plugins/crew.ts" },
    dependencies: { "@x/agent-tools": "workspace:*" },
    peerDependencies: { "@x/agent-judge": "*", sdk: ">=1" },
    devDependencies: { sdk: "1.0.0" },
  });
  const oar = pkg("oar", { peerDependencies: { oar: ">=2", sdk: ">=1" } });
  const tools = pkg("tools", { dependencies: { lib: "^3" } });
  const judge = pkg("judge");

  test("the root's identity, exports with types first, no repository-only fields", () => {
    const m = manifest(root, [kit, oar, tools, judge]);
    expect(m.name).toBe(ROOT);
    expect(m.version).toBe("1.2.0");
    expect(m.description).toBe("kept");
    expect(m.repository).toEqual(root.repository);
    expect(m.exports).toEqual({
      "./kit": {
        types: "./dist/kit/index.d.ts",
        default: "./dist/kit/index.js",
      },
      "./kit/crew": {
        types: "./dist/kit/plugins/crew.d.ts",
        default: "./dist/kit/plugins/crew.js",
      },
      "./judge": {
        types: "./dist/judge/index.d.ts",
        default: "./dist/judge/index.js",
      },
      "./oar": {
        types: "./dist/oar/index.d.ts",
        default: "./dist/oar/index.js",
      },
      "./tools": {
        types: "./dist/tools/index.d.ts",
        default: "./dist/tools/index.js",
      },
    });
    const first = (m.exports as Record<string, object>)["./kit"] ?? {};
    expect(Object.keys(first)).toEqual(["types", "default"]);
    expect(m.publishConfig).toEqual({ access: "public" });
    for (const f of ["private", "workspaces", "scripts", "devDependencies"])
      expect(m).not.toHaveProperty(f);
  });

  test("externals merge; siblings drop out (one missing throws); every peer is optional", () => {
    const m = manifest(root, [kit, oar, tools, judge]);
    expect(m.dependencies).toEqual({ lib: "^3" });
    expect(m.peerDependencies).toEqual({ oar: ">=2", sdk: ">=1" });
    expect(m.peerDependenciesMeta).toEqual({
      oar: { optional: true },
      sdk: { optional: true },
    });
    expect(JSON.stringify(m)).not.toContain("workspace:");
  });

  test("one external with two ranges, or as dependency and peer, throws", () => {
    expect(() =>
      manifest(root, [oar, pkg("pi", { peerDependencies: { sdk: ">=2" } })]),
    ).toThrow(/sdk is ">=1" in one package and ">=2"/);
    expect(() =>
      manifest(root, [oar, pkg("pi", { dependencies: { sdk: ">=1" } })]),
    ).toThrow(/both a dependency and a peer/);
    expect(() => manifest(root, [kit, tools])).toThrow(
      /needs @x\/agent-judge, which is not a workspace package/,
    );
    expect(() =>
      manifest(root, [pkg("pi", { optionalDependencies: { x: "1" } })]),
    ).toThrow(/optionalDependencies are not supported/);
  });

  test("the repository's packages make one manifest", () => {
    const m = manifest(readRoot(), readPackages());
    expect(m.name).toBe(readRoot().name);
    expect(Object.keys(m.exports ?? {}).length).toBeGreaterThan(0);
    expect(JSON.stringify(m)).not.toContain("workspace:");
  });
});

describe("rewriteImports", () => {
  const all = entries(
    [
      pkg("tools"),
      pkg("inbox", {
        exports: { ".": "./src/index.ts", "./channels": "./src/channels.ts" },
      }),
    ],
    ROOT,
  );
  const by = new Map(all.map((e) => [e.specifier, e]));

  test("workspace imports become relative paths into dist", () => {
    const text = [
      'import { s } from "@x/agent-tools";',
      'export * from "@x/agent-inbox/channels";',
      'export type E = import("@x/agent-inbox").Entry;',
      'import { z } from "zod";',
      'import { readFile } from "node:fs/promises";',
    ].join("\n");
    expect(rewriteImports(text, "kit/plugins/crew.d.ts", by, ROOT)).toBe(
      [
        'import { s } from "../../tools/index.js";',
        'export * from "../../inbox/channels.js";',
        'export type E = import("../../inbox/index.js").Entry;',
        'import { z } from "zod";',
        'import { readFile } from "node:fs/promises";',
      ].join("\n"),
    );
    expect(
      rewriteImports('import "@x/agent-tools";', "tools/x.js", by, ROOT),
    ).toBe('import "./index.js";');
  });

  test("relative .ts specifiers become .js; .d.ts and .js stay", () => {
    const text = [
      'import type { A } from "./types.ts";',
      'export * from "../core/index.ts";',
      'export type B = import("./b.ts").B;',
      'import "./plain.js";',
      'export * from "./ambient.d.ts";',
    ].join("\n");
    expect(rewriteImports(text, "kit/a.d.ts", by, ROOT)).toBe(
      [
        'import type { A } from "./types.js";',
        'export * from "../core/index.js";',
        'export type B = import("./b.js").B;',
        'import "./plain.js";',
        'export * from "./ambient.d.ts";',
      ].join("\n"),
    );
  });

  test("a workspace import no package exports throws", () => {
    expect(() =>
      rewriteImports(
        'import { x } from "@x/agent-tools/src/x.ts";',
        "kit/a.js",
        by,
        ROOT,
      ),
    ).toThrow(/no workspace package exports/);
  });
});

test("imports the manifest does not declare are found", () => {
  expect(packageOf("@x/a/core")).toBe("@x/a");
  expect(packageOf("zod/v4")).toBe("zod");
  expect(packageOf("./a.js")).toBeNull();
  expect(packageOf("node:fs")).toBeNull();
  const json: Manifest = {
    name: ROOT,
    version: "1.0.0",
    dependencies: { lib: "^1" },
    peerDependencies: { peer: "*" },
  };
  expect(
    undeclared(json, [
      `${ROOT}/kit`,
      "lib",
      "peer/sub",
      "node:path",
      "./x.js",
      "@y/z/q",
      "zod",
    ]),
  ).toEqual(["@y/z", "zod"]);
});

test("a released version npm lacks is due; prereleases go out under next", () => {
  expect(due("1.0.0", new Set())).toBe(true);
  expect(due("1.0.0", new Set(["1.0.0"]))).toBe(false);
  expect(due(UNRELEASED, new Set())).toBe(false);
  expect(distTag("1.2.0")).toBe("latest");
  expect(distTag("1.2.0-beta.1")).toBe("next");
});
