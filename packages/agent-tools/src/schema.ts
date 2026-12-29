/**
 * Input schemas: one definition that checks a call's input and prints the
 * JSON Schema the runtime shows the model. No dependencies; `s` covers what
 * tool inputs use (objects, strings, numbers, booleans, enums, arrays,
 * optional and nullable fields, descriptions, bounds). Any library that
 * implements Standard Schema with Standard JSON Schema (zod 4, …) plugs in
 * through `fromStandard`.
 *
 * Checking is strict: no coercion, unknown object fields are rejected, so a
 * model's mistake comes back as an issue with its path instead of being
 * guessed at.
 *
 * Fields marked `secret()` are masked wherever a call is reported.
 *
 * Pure: no IO.
 */

export type JsonSchema = Record<string, unknown>;

export interface Issue {
  /** `a.b[0]`; "" for the input itself. */
  path: string;
  message: string;
}

export type Checked<T> =
  | { ok: true; value: T }
  | { ok: false; issues: Issue[] };

export interface Schema<T, Optional extends boolean = false> {
  /** Present (true) on optional schemas, so object types know which keys may be missing. */
  readonly isOptional: Optional;
  readonly isSecret: boolean;
  json(): JsonSchema;
  check(value: unknown, path?: string): Checked<T>;
  /** Secret paths below this schema (for masking): `a.b`, `[]` for every array item. */
  secrets(): string[];
  describe(text: string): Schema<T, Optional>;
  optional(): Schema<T, true>;
  nullable(): Schema<T | null, Optional>;
  secret(): Schema<T, Optional>;
}

// biome-ignore lint/suspicious/noExplicitAny: the shape's members are any schema
export type Shape = Record<string, Schema<any, boolean>>;
export type Infer<S> = S extends Schema<infer T, boolean> ? T : never;
type Simplify<T> = { [K in keyof T]: T[K] } & {};
export type InferShape<Sh extends Shape> = Simplify<
  {
    [K in keyof Sh as Sh[K]["isOptional"] extends true ? never : K]: Infer<
      Sh[K]
    >;
  } & {
    [K in keyof Sh as Sh[K]["isOptional"] extends true ? K : never]?: Infer<
      Sh[K]
    >;
  }
>;

export interface ObjectSchema<T, Sh extends Shape = Shape> extends Schema<T> {
  readonly shape: Sh;
}

const at = (path: string, key: string | number) =>
  typeof key === "number" ? `${path}[${key}]` : path ? `${path}.${key}` : key;
const describeValue = (v: unknown) =>
  v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
const bad = (path: string, message: string): Checked<never> => ({
  ok: false,
  issues: [{ path, message }],
});

interface Core<T> {
  json: () => JsonSchema;
  check: (value: unknown, path: string) => Checked<T>;
  secrets?: () => string[];
}

function make<T, O extends boolean = false>(
  core: Core<T>,
  flags: { optional?: boolean; secret?: boolean; description?: string } = {},
): Schema<T, O> {
  const self: Schema<T, O> = {
    isOptional: (flags.optional ?? false) as O,
    isSecret: flags.secret ?? false,
    json: () => {
      const j = core.json();
      return flags.description ? { ...j, description: flags.description } : j;
    },
    check: (value, path = "") => core.check(value, path),
    secrets: () => [...(flags.secret ? [""] : []), ...(core.secrets?.() ?? [])],
    describe: (description) => make<T, O>(core, { ...flags, description }),
    optional: () => make<T, true>(core, { ...flags, optional: true }),
    secret: () => make<T, O>(core, { ...flags, secret: true }),
    nullable: () =>
      make<T | null, O>(
        {
          json: () => ({ anyOf: [core.json(), { type: "null" }] }),
          check: (v, p) =>
            v === null ? { ok: true, value: null } : core.check(v, p),
          ...(core.secrets ? { secrets: core.secrets } : {}),
        },
        flags,
      ),
  };
  return self;
}

function string(
  o: { min?: number; max?: number; pattern?: RegExp } = {},
): Schema<string> {
  return make({
    json: () => ({
      type: "string",
      ...(o.min === undefined ? {} : { minLength: o.min }),
      ...(o.max === undefined ? {} : { maxLength: o.max }),
      ...(o.pattern ? { pattern: o.pattern.source } : {}),
    }),
    check: (v, p) => {
      if (typeof v !== "string")
        return bad(p, `expected a string, got ${describeValue(v)}`);
      if (o.min !== undefined && v.length < o.min)
        return bad(p, `at least ${o.min} characters`);
      if (o.max !== undefined && v.length > o.max)
        return bad(p, `at most ${o.max} characters`);
      if (o.pattern && !o.pattern.test(v))
        return bad(p, `must match ${o.pattern.source}`);
      return { ok: true, value: v };
    },
  });
}

function numeric(
  integer: boolean,
  o: { min?: number; max?: number } = {},
): Schema<number> {
  return make({
    json: () => ({
      type: integer ? "integer" : "number",
      ...(o.min === undefined ? {} : { minimum: o.min }),
      ...(o.max === undefined ? {} : { maximum: o.max }),
    }),
    check: (v, p) => {
      if (typeof v !== "number" || !Number.isFinite(v))
        return bad(p, `expected a number, got ${describeValue(v)}`);
      if (integer && !Number.isInteger(v)) return bad(p, "expected an integer");
      if (o.min !== undefined && v < o.min) return bad(p, `at least ${o.min}`);
      if (o.max !== undefined && v > o.max) return bad(p, `at most ${o.max}`);
      return { ok: true, value: v };
    },
  });
}

function boolean(): Schema<boolean> {
  return make({
    json: () => ({ type: "boolean" }),
    check: (v, p) =>
      typeof v === "boolean"
        ? { ok: true, value: v }
        : bad(p, `expected a boolean, got ${describeValue(v)}`),
  });
}

function enumOf<const V extends readonly (string | number)[]>(
  values: V,
): Schema<V[number]> {
  return make({
    json: () => ({ enum: [...values] }),
    check: (v, p) =>
      values.includes(v as V[number])
        ? { ok: true, value: v as V[number] }
        : bad(
            p,
            `expected one of ${values.map((x) => JSON.stringify(x)).join(", ")}`,
          ),
  });
}

// biome-ignore lint/suspicious/noExplicitAny: any item schema
function array<I extends Schema<any, boolean>>(
  item: I,
  o: { min?: number; max?: number } = {},
): Schema<Infer<I>[]> {
  return make({
    json: () => ({
      type: "array",
      items: item.json(),
      ...(o.min === undefined ? {} : { minItems: o.min }),
      ...(o.max === undefined ? {} : { maxItems: o.max }),
    }),
    check: (v, p) => {
      if (!Array.isArray(v))
        return bad(p, `expected an array, got ${describeValue(v)}`);
      if (o.min !== undefined && v.length < o.min)
        return bad(p, `at least ${o.min} items`);
      if (o.max !== undefined && v.length > o.max)
        return bad(p, `at most ${o.max} items`);
      const issues: Issue[] = [];
      const out: Infer<I>[] = [];
      v.forEach((x, i) => {
        const r = item.check(x, at(p, i));
        if (r.ok) out.push(r.value as Infer<I>);
        else issues.push(...r.issues);
      });
      return issues.length ? { ok: false, issues } : { ok: true, value: out };
    },
    secrets: () => item.secrets().map((s) => (s ? `[].${s}` : "[]")),
  });
}

function object<Sh extends Shape>(shape: Sh): ObjectSchema<InferShape<Sh>, Sh> {
  const base = make<InferShape<Sh>>({
    json: () => {
      const required = Object.keys(shape).filter((k) => !shape[k]?.isOptional);
      return {
        type: "object",
        properties: Object.fromEntries(
          Object.entries(shape).map(([k, s]) => [k, s.json()]),
        ),
        ...(required.length ? { required } : {}),
        additionalProperties: false,
      };
    },
    check: (v, p) => {
      if (v === null || typeof v !== "object" || Array.isArray(v))
        return bad(p, `expected an object, got ${describeValue(v)}`);
      const input = v as Record<string, unknown>;
      const issues: Issue[] = [];
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(input))
        if (!(k in shape))
          issues.push({ path: at(p, k), message: "unknown field" });
      for (const [k, s] of Object.entries(shape)) {
        if (input[k] === undefined) {
          if (!s.isOptional)
            issues.push({ path: at(p, k), message: "required" });
          continue;
        }
        const r = s.check(input[k], at(p, k));
        if (r.ok) out[k] = r.value;
        else issues.push(...r.issues);
      }
      return issues.length
        ? { ok: false, issues }
        : { ok: true, value: out as InferShape<Sh> };
    },
    secrets: () =>
      Object.entries(shape).flatMap(([k, s]) =>
        s
          .secrets()
          .map((x) => (x ? (x.startsWith("[") ? `${k}${x}` : `${k}.${x}`) : k)),
      ),
  });
  return { ...base, shape };
}

/** Any JSON value, unchecked: for pass-through payloads. */
function unknown(): Schema<unknown> {
  return make({ json: () => ({}), check: (v) => ({ ok: true, value: v }) });
}

export const s = {
  string,
  number: (o?: { min?: number; max?: number }) => numeric(false, o),
  integer: (o?: { min?: number; max?: number }) => numeric(true, o),
  boolean,
  enum: enumOf,
  array,
  object,
  unknown,
};

/** A field added to an object schema that is not its own (`withField`). Read at every use, so it may change. */
export interface AddedField {
  name: string;
  /** How it is printed; undefined: it is not, now. */
  json(): JsonSchema | undefined;
  /** Whether it is printed as required. What is refused is `check`'s to say. */
  required(): boolean;
  /** Of what was given, also `undefined` for nothing; a value of `undefined` leaves the field out. `rest`: the other fields as given. */
  check(
    value: unknown,
    rest: Readonly<Record<string, unknown>>,
  ): Checked<unknown>;
}

/**
 * An object schema with one more field, printed first. The schema itself
 * never sees it: it checks the rest, so it may refuse unknown fields. It
 * must not have a field of that name.
 */
export function withField<T>(
  input: ObjectSchema<T>,
  field: AddedField,
): ObjectSchema<T> {
  const { name } = field;
  const base = make<T>({
    json: () => {
      const own = input.json();
      const json = field.json();
      if (!json) return own;
      const required = [
        ...(field.required() ? [name] : []),
        ...((own.required as readonly string[] | undefined) ?? []),
      ];
      return {
        ...own,
        properties: { [name]: json, ...(own.properties as object | undefined) },
        ...(required.length ? { required } : {}),
      };
    },
    check: (v, p) => {
      if (v === null || typeof v !== "object" || Array.isArray(v))
        return input.check(v, p);
      const { [name]: given, ...rest } = v as Record<string, unknown>;
      const mine = field.check(given, rest);
      const others = input.check(rest, p);
      if (mine.ok && others.ok)
        return {
          ok: true,
          value: (mine.value === undefined
            ? others.value
            : { [name]: mine.value, ...others.value }) as T,
        };
      return {
        ok: false,
        issues: [
          ...(mine.ok
            ? []
            : mine.issues.map((i) => ({
                ...i,
                path: at(p, i.path ? `${name}.${i.path}` : name),
              }))),
          ...(others.ok ? [] : others.issues),
        ],
      };
    },
    secrets: () => input.secrets(),
  });
  return { ...base, shape: input.shape };
}

/** The parts of Standard Schema (+ Standard JSON Schema) this package reads. */
export interface StandardSchemaLike<T> {
  readonly "~standard": {
    readonly validate: (value: unknown) => unknown;
    readonly types?: { readonly output: T } | undefined;
    readonly jsonSchema?: {
      readonly input: (options: { target: string }) => JsonSchema;
    };
  };
}

/**
 * An object schema from any Standard Schema library that can print JSON
 * Schema (zod 4, …). Sync validation only. Use the library's closed object
 * (`z.strictObject`) so unknown fields are refused, as `s.object` does.
 */
export function fromStandard<T>(
  schema: StandardSchemaLike<T>,
  options: { secrets?: string[] } = {},
): ObjectSchema<T> {
  const std = schema["~standard"];
  const printer = std.jsonSchema;
  if (!printer) throw new Error("the schema cannot print JSON Schema");
  const json = (): JsonSchema => {
    const { $schema: _, ...rest } = printer.input({ target: "draft-2020-12" });
    return rest;
  };
  if (json().type !== "object")
    throw new Error("a tool's input must be an object schema");
  const core: Core<T> = {
    json,
    check: (v, p) => {
      const r = std.validate(v);
      if (r instanceof Promise)
        throw new Error("asynchronous validation is not supported");
      const result = r as {
        value?: T;
        issues?: readonly {
          message: string;
          path?: readonly (PropertyKey | { key: PropertyKey })[];
        }[];
      };
      if (!result.issues) return { ok: true, value: result.value as T };
      return {
        ok: false,
        issues: result.issues.map((i) => ({
          path: (i.path ?? []).reduce<string>(
            (acc, seg) =>
              at(
                acc,
                (typeof seg === "object" ? seg.key : seg) as string | number,
              ),
            p,
          ),
          message: i.message,
        })),
      };
    },
    secrets: () => options.secrets ?? [],
  };
  return { ...make(core), shape: {} };
}
