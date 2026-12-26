import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { DOC, renderDefaults } from "../scripts/defaults.ts";

test("docs/defaults.md lists every package's defaults (bun scripts/defaults.ts)", () => {
  expect(readFileSync(DOC, "utf8")).toBe(renderDefaults());
});
