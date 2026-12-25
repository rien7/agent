/**
 * Contract suite every tool must pass. Framework-free: pass your runner's
 * `test` and a factory returning the tool, a scope, and inputs it must take
 * and refuse.
 */

import { invoke } from "./call.ts";
import { NAME, type Tool } from "./tool.ts";

type Register = (name: string, fn: () => Promise<void>) => void;

export interface ToolFixture<S> {
  tool: Tool<S>;
  scope: S;
  /** Inputs the schema accepts (the handler may still fail them). */
  valid: readonly unknown[];
  /** Inputs the schema refuses. */
  invalid: readonly unknown[];
}

function fail(what: string): never {
  throw new Error(what);
}

export function toolContract<S>(
  register: Register,
  make: () => Promise<ToolFixture<S>> | ToolFixture<S>,
) {
  register(
    "a valid name, a description, an object schema that refuses unknown fields",
    async () => {
      const { tool } = await make();
      if (!NAME.test(tool.name)) fail(`invalid name ${tool.name}`);
      if (tool.description.trim() === "") fail("empty description");
      const j = tool.input.json();
      if (j.type !== "object") fail("the input schema is not an object");
      if (j.additionalProperties !== false)
        fail("the input schema accepts unknown fields");
      JSON.parse(JSON.stringify(j));
    },
  );

  register(
    "valid inputs pass the schema; invalid ones fail with issues",
    async () => {
      const { tool, valid, invalid } = await make();
      if (valid.length === 0 || invalid.length === 0)
        fail("the fixture needs valid and invalid inputs");
      for (const v of valid) {
        const r = tool.input.check(v);
        if (!r.ok) fail(`refused a valid input: ${JSON.stringify(r.issues)}`);
      }
      for (const v of invalid) {
        const r = tool.input.check(v);
        if (r.ok) fail(`accepted an invalid input: ${JSON.stringify(v)}`);
        if (r.issues.length === 0) fail("refused without issues");
      }
    },
  );

  register(
    "calls come back as results, within the tool's text limit",
    async () => {
      const { tool, scope, valid, invalid } = await make();
      for (const v of valid) {
        const { result } = await invoke(tool, v, { scope });
        if (!result.ok && result.error.code === "too_large")
          fail(`over its text limit for ${JSON.stringify(v)}`);
        if (!result.ok && result.error.code === "internal")
          fail(
            `internal error for ${JSON.stringify(v)}: ${result.error.message}`,
          );
      }
      for (const v of invalid) {
        const { result } = await invoke(tool, v, { scope });
        if (result.ok || result.error.code !== "invalid_input")
          fail(`an invalid input was not refused as invalid_input`);
      }
    },
  );

  register("a cancelled call is not run", async () => {
    const { tool, scope, valid } = await make();
    const signal = AbortSignal.abort();
    const { result } = await invoke(tool, valid[0], { scope, signal });
    if (result.ok || result.error.code !== "cancelled")
      fail("a cancelled call ran");
  });
}
