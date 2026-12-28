/**
 * Renders docs/defaults.md from each package's `src/defaults.ts`: every
 * default, its value as written and its doc comment. `bun scripts/defaults.ts`
 * writes the file; `test/defaults.test.ts` fails when it is out of date.
 */

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const ROOT = join(import.meta.dir, "..");
export const DOC = join(ROOT, "docs", "defaults.md");

const doc = (node: ts.Node, sf: ts.SourceFile): string => {
  const ranges = ts.getLeadingCommentRanges(sf.text, node.getFullStart()) ?? [];
  const last = ranges.at(-1);
  if (!last) return "";
  return sf.text
    .slice(last.pos, last.end)
    .replace(/^\/\*\*?|\*\/$/g, "")
    .split("\n")
    .map((l) => l.replace(/^\s*\*\s?/, "").trim())
    .filter(Boolean)
    .join(" ");
};

const cell = (s: string) => s.replace(/\|/g, "\\|");

/** A value as written, on one line; long text is described instead. */
function shown(node: ts.Expression, sf: ts.SourceFile): string {
  if (
    (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
    node.text.length > 60
  )
    return `(text, ${node.text.length} characters)`;
  const text = node
    .getText(sf)
    .replace(/\s+/g, " ")
    .replace(/, ([\]}])/g, " $1");
  return `\`${text.length > 120 ? `${text.slice(0, 117)}…` : text}\``;
}

interface Row {
  key: string;
  value: string;
  what: string;
}

function rowsOf(
  obj: ts.ObjectLiteralExpression,
  sf: ts.SourceFile,
  path: string[],
  groups: { name: string; what: string; rows: Row[] }[],
) {
  for (const p of obj.properties) {
    if (!ts.isPropertyAssignment(p)) continue;
    const name = p.name.getText(sf);
    const init = p.initializer;
    if (path.length === 0 && ts.isObjectLiteralExpression(init)) {
      const g = { name, what: doc(p, sf), rows: [] as Row[] };
      groups.push(g);
      rowsOf(init, sf, [name], groups);
      continue;
    }
    const g = groups.at(-1);
    if (!g) continue;
    g.rows.push({
      key: [...path.slice(1), name].join("."),
      value: shown(init, sf),
      what: doc(p, sf),
    });
  }
}

export function renderDefaults(): string {
  const out = [
    "# Defaults",
    "",
    "Every value a package uses when an option is not given, by package. Each package keeps its defaults in one exported object in `src/defaults.ts` (`runDefaults`, `kitDefaults`…); code and option comments refer to it, so a value is written once. This file is generated from those modules (`bun scripts/defaults.ts`); a test fails when it is out of date.",
    "",
  ];
  const packages = readdirSync(join(ROOT, "packages")).sort();
  for (const pkg of packages) {
    const file = join(ROOT, "packages", pkg, "src", "defaults.ts");
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);
    for (const st of sf.statements) {
      if (!ts.isVariableStatement(st)) continue;
      for (const d of st.declarationList.declarations) {
        let init = d.initializer;
        if (init && ts.isAsExpression(init)) init = init.expression;
        if (!init || !ts.isObjectLiteralExpression(init)) continue;
        const groups: { name: string; what: string; rows: Row[] }[] = [];
        rowsOf(init, sf, [], groups);
        out.push(
          `## @rien7/${pkg.replace(/^agent-/, "agent/")}: \`${d.name.getText(sf)}\``,
          "",
        );
        for (const g of groups) {
          out.push(`### \`${g.name}\`${g.what ? `: ${g.what}` : ""}`, "");
          out.push("| Key | Default | What |", "| --- | --- | --- |");
          for (const r of g.rows)
            out.push(`| \`${r.key}\` | ${cell(r.value)} | ${cell(r.what)} |`);
          out.push("");
        }
      }
    }
  }
  return `${out.join("\n").trimEnd()}\n`;
}

if (import.meta.main) {
  writeFileSync(DOC, renderDefaults());
  console.log(`wrote ${DOC}`);
}
