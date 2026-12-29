import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTelemetry, type TelemetryEvent } from "@rien7/agent-telemetry";
import type { Issue, JsonSchema } from "@rien7/agent-tools";
import { Ajv2020 } from "ajv/dist/2020.js";
import { kitDefaults } from "../src/defaults.ts";
import { mcpInput } from "../src/mcp-input.ts";
import { agentWith, closeAll, closing, server, until } from "./with-servers.ts";

const issues = (schema: JsonSchema, value: unknown): Issue[] => {
  const { input, checked } = mcpInput(schema);
  expect(checked).toBe(true);
  const r = input.check(value);
  return r.ok ? [] : r.issues;
};
const object = (properties: JsonSchema, more: JsonSchema = {}) => ({
  type: "object",
  properties,
  ...more,
});

describe("mcpInput", () => {
  test("a missing field, and a wrong type deep in an array, by path", () => {
    const schema = object(
      {
        a: object({
          b: {
            type: "array",
            items: object({ c: { type: "integer" } }, { required: ["c"] }),
          },
        }),
      },
      { required: ["a", "z"] },
    );
    expect(issues(schema, { a: { b: [{ c: 1 }, { c: "2" }, {}] } })).toEqual([
      { path: "z", message: "required" },
      { path: "a.b[1].c", message: "expected an integer, got string" },
      { path: "a.b[2].c", message: "required" },
    ]);
    // Nothing is coerced, filled in or taken out.
    const value = { a: { b: [{ c: 1, d: 2 }] }, z: null, more: true };
    expect(mcpInput(schema).input.check(value)).toEqual({ ok: true, value });
    // From where the caller says.
    expect(mcpInput(schema).input.check({ a: 1, z: 1 }, "in")).toEqual({
      ok: false,
      issues: [{ path: "in.a", message: "expected an object, got number" }],
    });
  });

  test("fields the schema does not name pass, unless it refuses them", () => {
    const names = { a: { type: "string" } };
    expect(issues(object(names), { a: "x", extra: 1 })).toEqual([]);
    for (const no of ["additionalProperties", "unevaluatedProperties"])
      expect(
        issues(object({ in: object(names, { [no]: false }) }), {
          in: { a: "x", extra: 1 },
          other: 1,
        }),
      ).toEqual([{ path: "in.extra", message: "unknown field" }]);
  });

  test("what is not an object is refused, whatever the schema", () => {
    for (const schema of [object({}), { $ref: "https://example.com/s" }])
      for (const [value, kind] of [
        [null, "null"],
        [[], "array"],
        ["{}", "string"],
        [undefined, "undefined"],
      ] as const)
        expect(mcpInput(schema).input.check(value)).toEqual({
          ok: false,
          issues: [{ path: "", message: `expected an object, got ${kind}` }],
        });
  });

  test("each keyword says what it wants", () => {
    const said = (schema: JsonSchema, value: unknown) =>
      issues(object({ f: schema }), { f: value }).map((i) => {
        expect(i.path).toBe("f");
        return i.message;
      });
    expect(said({ enum: ["x", 2] }, "y")).toEqual(['expected one of "x", 2']);
    expect(said({ const: "x" }, "y")).toEqual(['expected "x"']);
    expect(said({ type: ["string", "null"] }, 1)).toEqual([
      "expected a string or null, got number",
    ]);
    expect(said({ type: "string" }, null)).toEqual([
      "expected a string, got null",
    ]);
    expect(said({ type: "number", minimum: 3 }, 2)).toEqual(["must be >= 3"]);
    expect(
      said({ anyOf: [{ type: "number" }, { type: "null" }] }, "x"),
    ).toEqual([
      "expected a number, got string",
      "expected null, got string",
      "must match a schema in anyOf",
    ]);
    expect(said(false as never, 1)).toEqual(["is not allowed"]);
    // A format is a note, not a rule.
    expect(said({ type: "string", format: "email" }, "x")).toEqual([]);
  });

  test("rules between fields name the field they are about", () => {
    expect(
      issues(object({}, { dependentRequired: { a: ["b"] } }), { a: 1 }),
    ).toEqual([{ path: "b", message: "required with a" }]);
    expect(
      issues(
        object(
          {},
          // biome-ignore lint/suspicious/noThenProperty: JSON Schema's word
          { if: { required: ["a"] }, then: { required: ["b"] } },
        ),
        { a: 1 },
      ),
    ).toEqual([{ path: "b", message: "required" }]);
    expect(issues(object({}, { propertyNames: false }), { a: 1 })).toEqual([
      { path: "a", message: "the field's name is not allowed" },
    ]);
    expect(
      issues(object({ in: object({}, { propertyNames: { maxLength: 2 } }) }), {
        in: { long: 1 },
      }),
    ).toEqual([
      {
        path: "in.long",
        message: "the field's name must NOT have more than 2 characters",
      },
    ]);
  });

  test("names with the characters of a path, and those every object has", () => {
    expect(
      issues(object({ "a/b~c": { type: "string" }, m: { type: "object" } }), {
        "a/b~c": 1,
        m: 1,
      }).map((i) => i.path),
    ).toEqual(["a/b~c", "m"]);
    // An index only in an array.
    expect(
      issues(object({ m: object({ 0: { type: "string" } }) }), { m: { 0: 1 } }),
    ).toEqual([{ path: "m.0", message: "expected a string, got number" }]);
    expect(issues(object({}, { required: ["toString"] }), {})).toEqual([
      { path: "toString", message: "required" },
    ]);
  });

  test("the dialect it names, or either", () => {
    const tuple = object({ t: { type: "array", items: [{ type: "string" }] } });
    const draft7 = "http://json-schema.org/draft-07/schema#";
    const wrong = [{ path: "t[0]", message: "expected a string, got number" }];
    expect(issues({ $schema: draft7, ...tuple }, { t: [1] })).toEqual(wrong);
    expect(issues(tuple, { t: [1] })).toEqual(wrong);
    const now = "https://json-schema.org/draft/2020-12/schema";
    expect(mcpInput({ $schema: now, ...tuple }).checked).toBe(false);
    const prefix = object({
      t: { type: "array", prefixItems: [{ type: "string" }] },
    });
    expect(issues({ $schema: now, ...prefix }, { t: [1] })).toEqual(wrong);
    expect(issues(prefix, { t: [1] })).toEqual(wrong);
    // The model is shown the schema without the dialect, as an object's.
    expect(mcpInput({ $schema: now, properties: {} }).input.json()).toEqual({
      properties: {},
      type: "object",
    });
  });

  test("patterns that are only valid without the unicode flag still count", () => {
    const schema = object({ f: { type: "string", pattern: "^[\\w-.]+$" } });
    expect(issues(schema, { f: "a-b.c" })).toEqual([]);
    expect(issues(schema, { f: "a b" }).length).toBe(1);
  });

  test("two schemas of one $id are told apart", () => {
    const of = (type: string) => object({ f: { type } }, { $id: "same" });
    expect(issues(of("string"), { f: "x" })).toEqual([]);
    expect(issues(of("number"), { f: "x" }).length).toBe(1);
  });

  test("a list that comes again is not compiled again", () => {
    const compile = spyOn(Ajv2020.prototype, "compile");
    try {
      const schema = () => object({ once: { type: "string" } });
      for (let i = 0; i < 3; i++)
        expect(issues(schema(), { once: 1 }).length).toBe(1);
      expect(compile).toHaveBeenCalledTimes(1);
      const bad = () => object({ once: { type: "text" } });
      expect(mcpInput(bad()).checked).toBe(false);
      const tried = compile.mock.calls.length;
      expect(mcpInput(bad()).checked).toBe(false);
      expect(compile).toHaveBeenCalledTimes(tried);
    } finally {
      compile.mockRestore();
    }
  });

  test("a schema that cannot be compiled takes any object", () => {
    for (const bad of [
      object({ a: { $ref: "https://example.com/elsewhere" } }),
      object({ a: { $ref: "#/$defs/missing" } }),
      object({ a: { type: "string", pattern: "(" } }),
      object({ a: { type: "text" } }),
      // Its validator would answer with a promise.
      object({ a: { type: "string" } }, { $async: true }),
    ]) {
      const { input, checked } = mcpInput(bad);
      expect(checked).toBe(false);
      expect(input.check({ a: 1 })).toEqual({ ok: true, value: { a: 1 } });
      expect(input.json()).toEqual(bad);
    }
  });

  test("what looks like a secret is masked, long lists are cut, and many issues are counted", () => {
    const token = `ghp_${"a1b2c3".repeat(4)}`;
    const strict = object({}, { additionalProperties: false });
    expect(issues(strict, { [token]: 1 })).toEqual([
      { path: "•••", message: "unknown field" },
    ]);
    expect(issues(object({ f: { enum: [token] } }), { f: 1 })).toEqual([
      { path: "f", message: 'expected one of "•••"' },
    ]);
    const { issuesMax, issueChars } = kitDefaults.mcp;
    const [long] = issues(
      object({ f: { enum: Array.from({ length: 500 }, (_, i) => `v${i}`) } }),
      { f: 1 },
    );
    expect(long?.message.length).toBe(issueChars);
    const many = issues(
      object({ f: { type: "array", items: { type: "string" } } }),
      { f: Array(issuesMax + 5).fill(1) },
    );
    expect(many.length).toBe(issuesMax + 1);
    expect(many.at(-1)).toEqual({ path: "", message: "and 5 more" });
  });
});

describe("a server's tools", () => {
  afterEach(closeAll);

  test("are called with what their schema takes; one that cannot be used is said on the part", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-"));
    closing(() => rm(dir, { recursive: true, force: true }));
    const EXTRAS = join(dir, "extras.json");
    const list = (tools: unknown[]) => writeFile(EXTRAS, JSON.stringify(tools));
    const odd = object({ a: { $ref: "https://example.com/elsewhere" } });
    await list([{ name: "odd", inputSchema: odd }]);
    const s = server();
    const events: TelemetryEvent[] = [];
    const { agent } = await agentWith(
      [{ ...s.spec, env: { ...("env" in s.spec ? s.spec.env : {}), EXTRAS } }],
      {},
      {
        telemetry: createTelemetry({
          sinks: [{ write: (e) => void events.push(e) }],
          content: "none",
        }),
      },
    );
    const call = async (name: string, input: unknown) =>
      (await agent.call(name, input)).result;
    expect(await call("fx-echo", { text: 5, more: 1 })).toEqual({
      ok: false,
      error: {
        code: "invalid_input",
        message: "the input does not match the tool's schema",
        retry: "fix_input",
        issues: [{ path: "text", message: "expected a string, got number" }],
      },
    });
    expect((await call("fx-echo", { text: "x", more: 1 })).ok).toBe(true);

    const part = () => agent.plugins().flatMap((p) => p.parts)[0];
    expect(part()).toMatchObject({
      state: "ready",
      message: "input not checked, as their schema cannot be used: fx-odd",
    });
    expect(part()?.reason).toBeUndefined();
    // It is sent as it is.
    expect((await call("fx-odd", { a: 1 })).ok).toBe(true);

    // Listed again with one that can be: it is checked, and nothing is left to say.
    const next = [
      {
        name: "odd",
        inputSchema: object({ a: { type: "string", pattern: "^zq" } }),
      },
    ];
    expect((await call("fx-retool", { tools: next })).ok).toBe(true);
    await until(() => part()?.message === undefined, "listed again");
    expect(await call("fx-odd", { a: "b" })).toMatchObject({
      ok: false,
      error: {
        code: "invalid_input",
        issues: [{ path: "a", message: 'must match pattern "^zq"' }],
      },
    });
    // Telemetry has where, not what the schema says.
    expect(JSON.stringify(events)).toContain('"issues":["a"]');
    expect(JSON.stringify(events)).not.toContain("^zq");
  });
});
