/**
 * An MCP tool's input, checked against the schema its server gave. The
 * server's schema decides: fields it does not name are let through unless it
 * says otherwise, `format` is a note as JSON Schema has it, and nothing is
 * coerced or filled in.
 */

import {
  type Issue,
  type JsonSchema,
  maskTokens,
  type ObjectSchema,
} from "@rien7/agent-tools";
import {
  Ajv,
  type ErrorObject,
  type Options,
  type ValidateFunction,
} from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import { kitDefaults } from "./defaults.ts";

const OPTIONS: Options = {
  strict: false,
  // The schema's own validity shows when it is compiled.
  validateSchema: false,
  meta: false,
  validateFormats: false,
  allErrors: true,
  ownProperties: true,
  logger: false,
};

/** Validators by schema text (null: it cannot be compiled): lists repeat, and so do agents. */
const compiled = new Map<string, ValidateFunction | null>();

function compile(schema: JsonSchema, dialect: unknown) {
  const old = /draft-0[67]/.test(String(dialect));
  // One that names no dialect may be written in the older one.
  const makers = old
    ? [Ajv]
    : dialect === undefined
      ? [Ajv2020, Ajv]
      : [Ajv2020];
  // Many patterns are not valid with the `u` flag ajv gives them first.
  for (const Maker of makers)
    for (const unicodeRegExp of [true, false])
      try {
        // One each: two schemas may have the same `$id`.
        const f = new Maker({ ...OPTIONS, unicodeRegExp }).compile(schema);
        // An `$async` one answers with a promise, which would pass for true.
        return "$async" in f && f.$async ? null : f;
      } catch {
        // Another way, or none.
      }
  return null;
}

function validatorOf(schema: JsonSchema, dialect: unknown) {
  const key = JSON.stringify([dialect ?? null, schema]);
  const had = compiled.get(key);
  if (had !== undefined) return had;
  const f = compile(schema, dialect);
  if (compiled.size >= kitDefaults.mcp.schemasKept)
    compiled.delete(compiled.keys().next().value as string);
  compiled.set(key, f);
  return f;
}

const kindOf = (v: unknown) =>
  v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
const isObject = (v: unknown): v is Record<string, unknown> =>
  kindOf(v) === "object";
const under = (path: string, key: string) => (path ? `${path}.${key}` : key);

/** A JSON pointer into `value` as `a.b[0]`, and what is there. */
function locate(value: unknown, pointer: string, root: string) {
  let at = value;
  let path = root;
  for (const raw of pointer.split("/").slice(1)) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    path = Array.isArray(at) ? `${path}[${key}]` : under(path, key);
    at = (at as Record<string, unknown> | undefined)?.[key];
  }
  return { at, path };
}

const named = (type: string) =>
  type === "null" ? type : `${/^[aio]/.test(type) ? "an" : "a"} ${type}`;

function issueOf(e: ErrorObject, value: unknown, root: string): Issue {
  const { at, path } = locate(value, e.instancePath, root);
  const p = e.params as Record<string, unknown>;
  const said =
    e.keyword === "false schema"
      ? "is not allowed"
      : (e.message ?? `does not fit \`${e.keyword}\``);
  if (e.propertyName !== undefined)
    return {
      path: under(path, e.propertyName),
      message: `the field's name ${said}`,
    };
  switch (e.keyword) {
    case "required":
      return {
        path: under(path, String(p.missingProperty)),
        message: "required",
      };
    case "dependentRequired":
    case "dependencies":
      return {
        path: under(path, String(p.missingProperty)),
        message: `required with ${p.property}`,
      };
    case "additionalProperties":
    case "unevaluatedProperties":
      return {
        path: under(
          path,
          String(p.additionalProperty ?? p.unevaluatedProperty),
        ),
        message: "unknown field",
      };
    case "type":
      return {
        path,
        message: `expected ${[p.type]
          .flat()
          .map((t) => named(String(t)))
          .join(" or ")}, got ${kindOf(at)}`,
      };
    case "enum":
      return {
        path,
        message: `expected one of ${(p.allowedValues as unknown[]).map((v) => JSON.stringify(v)).join(", ")}`,
      };
    case "const":
      return { path, message: `expected ${JSON.stringify(p.allowedValue)}` };
    default:
      return { path, message: said };
  }
}

/** Errors that only say another one is there. */
const WRAPPERS = new Set(["if", "propertyNames"]);

function issuesOf(
  errors: readonly ErrorObject[],
  value: unknown,
  root: string,
): Issue[] {
  const { issuesMax, issueChars } = kitDefaults.mcp;
  const all = errors.filter((e) => !WRAPPERS.has(e.keyword));
  const out = all.slice(0, issuesMax).map((e) => {
    const { path, message } = issueOf(e, value, root);
    const said = maskTokens(message);
    return {
      path: maskTokens(path),
      message:
        said.length > issueChars ? `${said.slice(0, issueChars - 1)}…` : said,
    };
  });
  if (all.length > issuesMax)
    out.push({ path: root, message: `and ${all.length - issuesMax} more` });
  return out;
}

/**
 * The input of a server's tool. `checked` is false when its schema cannot be
 * compiled (a reference to somewhere else, a broken pattern): any object is
 * taken then, and the server checks it itself.
 */
export function mcpInput(given: JsonSchema): {
  input: ObjectSchema<Record<string, unknown>>;
  checked: boolean;
} {
  const { $schema: dialect, ...rest } = given;
  const json: JsonSchema = { ...rest, type: "object" };
  const valid = validatorOf(json, dialect);
  const self: ObjectSchema<Record<string, unknown>> = {
    isOptional: false,
    isSecret: false,
    shape: {},
    json: () => json,
    check: (v, path = "") => {
      if (!isObject(v))
        return {
          ok: false,
          issues: [{ path, message: `expected an object, got ${kindOf(v)}` }],
        };
      return !valid || valid(v)
        ? { ok: true, value: v }
        : { ok: false, issues: issuesOf(valid.errors ?? [], v, path) };
    },
    secrets: () => [],
    describe: () => self,
    optional: () => {
      throw new Error("an MCP tool's input is required");
    },
    nullable: () => {
      throw new Error("an MCP tool's input is not nullable");
    },
    secret: () => self,
  };
  return { input: self, checked: valid !== null };
}
