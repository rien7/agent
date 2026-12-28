import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

/**
 * The modules ship as subpaths of one package (`@rien7/agent/kit`), while
 * workspace code imports them by their workspace names (`@rien7/agent-kit`).
 * Text a reader sees (docs, and comments and strings in shipped source,
 * which reach the published declarations) names the published path; only
 * module specifiers use the workspace name.
 */

const ROOT = join(import.meta.dir, "..");
const WORKSPACE_NAME = /@rien7\/agent-[a-z]+/g;
/** Docs that explain the mapping itself. */
const EXEMPT = new Set(["docs/release.md"]);

function sources(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".ts"))
    .map((e) => join(e.parentPath, e.name).slice(ROOT.length + 1));
}

function shipped(): string[] {
  const out: string[] = [];
  for (const top of ["packages", "examples"])
    for (const name of readdirSync(join(ROOT, top)))
      if (existsSync(join(ROOT, top, name, "src")))
        out.push(...sources(join(top, name, "src")));
  return out;
}

function docs(): string[] {
  return [
    "README.md",
    ...readdirSync(join(ROOT, "docs")).map((f) => `docs/${f}`),
    ...readdirSync(join(ROOT, "examples")).map(
      (e) => `examples/${e}/README.md`,
    ),
  ].filter(
    (f) => f.endsWith(".md") && !EXEMPT.has(f) && existsSync(join(ROOT, f)),
  );
}

/** Where module specifiers sit: imports, exports, import types, dynamic imports. */
function specifiers(file: string, text: string): [number, number][] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const out: [number, number][] = [];
  const visit = (n: ts.Node) => {
    let spec: ts.Node | undefined;
    if (
      (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) &&
      n.moduleSpecifier
    )
      spec = n.moduleSpecifier;
    else if (ts.isImportTypeNode(n)) spec = n.argument;
    else if (
      ts.isCallExpression(n) &&
      n.expression.kind === ts.SyntaxKind.ImportKeyword
    )
      spec = n.arguments[0];
    if (spec) out.push([spec.getStart(sf), spec.getEnd()]);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

function workspaceNames(file: string, text: string): string[] {
  const keep = file.endsWith(".ts") ? specifiers(file, text) : [];
  const out: string[] = [];
  for (const m of text.matchAll(WORKSPACE_NAME)) {
    const at = m.index;
    if (keep.some(([a, b]) => at >= a && at < b)) continue;
    const line = text.slice(0, at).split("\n").length;
    out.push(
      `${file}:${line}: ${m[0]} (write ${m[0].replace("agent-", "agent/")})`,
    );
  }
  return out;
}

test("only module specifiers use workspace names", () => {
  const sample = [
    'import { a } from "@rien7/agent-kit";',
    'export type B = import("@rien7/agent-run/crew").B;',
    "/** Built on `@rien7/agent-tools`. */",
    'const scope = "@rien7/agent-telemetry";',
  ].join("\n");
  expect(workspaceNames("x.ts", sample)).toEqual([
    "x.ts:3: @rien7/agent-tools (write @rien7/agent/tools)",
    "x.ts:4: @rien7/agent-telemetry (write @rien7/agent/telemetry)",
  ]);
  expect(workspaceNames("x.md", "on `@rien7/agent-kit`")).toEqual([
    "x.md:1: @rien7/agent-kit (write @rien7/agent/kit)",
  ]);
});

test("docs and shipped source name modules by their published path", () => {
  const found = [...docs(), ...shipped()].flatMap((f) =>
    workspaceNames(f, readFileSync(join(ROOT, f), "utf8")),
  );
  expect(found).toEqual([]);
});
