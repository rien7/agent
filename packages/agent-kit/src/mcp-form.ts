/**
 * The form a server asks for during a call (MCP's elicitation, form mode):
 * its fields, the same as questions (`RuntimeQuestion`), and a person's
 * answers to these as what the server gets.
 *
 * Nothing is filled in for the person: a field left empty is not sent, also
 * where the server gives it a default.
 *
 * Pure: no IO.
 */

import { isCount, isObject, isString } from "./shape.ts";
import type { QuestionAnswer, RuntimeQuestion } from "./types.ts";

export interface FormOption {
  value: string;
  label: string;
}

/** One field of a form. */
export interface FormField {
  name: string;
  title?: string;
  description?: string;
  /** `choice`: one of `options`; `choices`: any of them. */
  type: "string" | "number" | "integer" | "boolean" | "choice" | "choices";
  options?: readonly FormOption[];
  required: boolean;
  /**
   * What is entered is not to be shown or kept: the server says so
   * (`format: "password"`, `writeOnly`, `sensitive`, `secret`), or its name does.
   */
  secret: boolean;
  /** The server's suggestion, to show. */
  default?: unknown;
  /** Least and most: of the text's length, the number, how many are chosen. */
  min?: number;
  max?: number;
  format?: string;
}

/** What an answer has wrong, by field. */
export interface FormIssue {
  field: string;
  message: string;
}

/** The answers do not fit the form: it is open still, to be answered again. */
export class FormError extends Error {
  constructor(readonly issues: readonly FormIssue[]) {
    super(issues.map((i) => `${i.field}: ${i.message}`).join("; "));
    this.name = "FormError";
  }
}

export type FormContent = Record<string, string | number | boolean | string[]>;

/** Most fields of a form. */
const FIELDS = 50;

const MARKS = ["sensitive", "secret", "x-sensitive", "x-secret", "writeOnly"];
const SECRET_NAME =
  /passw(?:or)?d|passphrase|secret|token|credential|api[-_ ]?key|private[-_ ]?key/i;

const strings = (v: unknown): string[] | null =>
  Array.isArray(v) && v.every(isString) ? v : null;

/** The options of a schema that lists them: `enum` (and `enumNames`), or `oneOf`/`anyOf` of `const` and `title`. */
function optionsOf(s: Record<string, unknown>): FormOption[] | null {
  const titled = s.oneOf ?? s.anyOf;
  if (Array.isArray(titled)) {
    const out = titled.flatMap((o) =>
      isObject(o) && isString(o.const)
        ? [{ value: o.const, label: isString(o.title) ? o.title : o.const }]
        : [],
    );
    return out.length === titled.length ? told(out) : null;
  }
  const values = strings(s.enum);
  if (!values) return null;
  const names = strings(s.enumNames);
  return told(
    values.map((value, i) => ({ value, label: names?.[i] ?? value })),
  );
}

/** Each by a label of its own: where two read the same, by their values. */
const told = (options: FormOption[]): FormOption[] => {
  const by = (o: FormOption) => o.label.trim().toLowerCase();
  const once = new Set(options.map(by)).size === options.length;
  const filled = options.every((o) => o.label.trim());
  return once && filled
    ? options
    : options.map(({ value }) => ({ value, label: value }));
};

function fieldOf(
  name: string,
  s: Record<string, unknown>,
  required: boolean,
): FormField | null {
  const base = {
    name,
    ...(isString(s.title) ? { title: s.title } : {}),
    ...(isString(s.description) ? { description: s.description } : {}),
    ...(s.default === undefined ? {} : { default: s.default }),
    required,
    secret: false,
  };
  const range = (min: unknown, max: unknown) => ({
    ...(isCount(min) ? { min } : {}),
    ...(isCount(max) ? { max } : {}),
  });
  if (s.type === "string") {
    const secret =
      MARKS.some((k) => s[k] === true) ||
      s.format === "password" ||
      SECRET_NAME.test(name) ||
      (isString(s.title) && SECRET_NAME.test(s.title));
    if (s.enum !== undefined || s.oneOf !== undefined) {
      const options = optionsOf(s);
      return options && { ...base, type: "choice", options, secret };
    }
    return {
      ...base,
      type: "string",
      secret,
      ...range(s.minLength, s.maxLength),
      ...(isString(s.format) ? { format: s.format } : {}),
    };
  }
  const secret = MARKS.some((k) => s[k] === true);
  if (s.type === "number" || s.type === "integer")
    return {
      ...base,
      type: s.type,
      secret,
      ...range(s.minimum, s.maximum),
    };
  if (s.type === "boolean") return { ...base, type: "boolean", secret };
  if (s.type === "array" && isObject(s.items)) {
    const options = optionsOf(s.items);
    return (
      options && {
        ...base,
        type: "choices",
        options,
        secret,
        ...range(s.minItems, s.maxItems),
      }
    );
  }
  return null;
}

/** The fields of a form's schema; null: it is not a flat one. */
export function formFields(schema: unknown): FormField[] | null {
  if (!isObject(schema) || schema.type !== "object") return null;
  const { properties } = schema;
  if (!isObject(properties)) return null;
  const required = strings(schema.required ?? []);
  const all = Object.entries(properties);
  if (!required || all.length > FIELDS) return null;
  const out: FormField[] = [];
  for (const [name, s] of all) {
    const f = isObject(s) ? fieldOf(name, s, required.includes(name)) : null;
    if (!f) return null;
    out.push(f);
  }
  return out;
}

/** A form's fields as questions, for whoever answers a runtime's. A question's id is the field's name. */
export const formQuestions = (
  fields: readonly FormField[],
): RuntimeQuestion[] =>
  fields.map((f) => {
    const options =
      f.type === "boolean"
        ? [{ label: "true" }, { label: "false" }]
        : f.options?.map(({ value, label }) => ({
            label,
            ...(value === label ? {} : { description: value }),
          }));
    const title = f.title?.trim() || f.name;
    const more = f.description?.trim();
    return {
      id: f.name,
      question: more ? `${title}: ${more}` : title,
      ...(options ? { options } : {}),
      multiSelect: f.type === "choices",
      allowOther: options === undefined,
      secret: f.secret,
      ...(f.required ? {} : { optional: true as const }),
    };
  });

const FORMATS: Record<string, (v: string) => boolean> = {
  email: (v) => /^[^\s@]+@[^\s@]+$/.test(v),
  uri: (v) => /^[A-Za-z][A-Za-z0-9+.-]*:\S+$/.test(v),
  date: (v) =>
    /^\d{4}-\d\d-\d\d$/.test(v) &&
    !Number.isNaN(Date.parse(v)) &&
    new Date(v).toISOString().startsWith(v),
  "date-time": (v) =>
    /^\d{4}-\d\d-\d\dT/.test(v) && !Number.isNaN(Date.parse(v)),
};

type Given = { selected?: readonly string[]; text?: string };

/** A field's value; undefined: none was given. Throws a message where it does not fit. */
function entered(f: FormField, a: Given): FormContent[string] | undefined {
  const all = a.selected?.length
    ? [...a.selected]
    : a.text === undefined
      ? []
      : [a.text];
  const said = all.filter((v) => v.trim() !== "");
  const [first] = said;
  if (first === undefined) return undefined;
  const range = (n: number, of: string) => {
    if (f.min !== undefined && n < f.min) throw `at least ${f.min}${of}`;
    if (f.max !== undefined && n > f.max) throw `at most ${f.max}${of}`;
  };
  const chosen = (v: string) => {
    const low = v.trim().toLowerCase();
    const o =
      f.options?.find((x) => x.value === v || x.label === v) ??
      f.options?.find((x) =>
        [x.value, x.label].some((t) => t.trim().toLowerCase() === low),
      );
    if (!o) throw `one of ${f.options?.map((x) => x.label).join(", ")}`;
    return o.value;
  };
  switch (f.type) {
    case "string": {
      range([...first].length, " characters");
      const fits = f.format === undefined ? undefined : FORMATS[f.format];
      if (fits && !fits(first)) throw `not a valid ${f.format}`;
      return first;
    }
    case "number":
    case "integer": {
      const n = Number(first.trim());
      if (!Number.isFinite(n)) throw "a number";
      if (f.type === "integer" && !Number.isInteger(n)) throw "a whole number";
      range(n, "");
      return n;
    }
    case "boolean": {
      const low = first.trim().toLowerCase();
      if (low !== "true" && low !== "false") throw "true or false";
      return low === "true";
    }
    case "choice":
      return chosen(first);
    case "choices": {
      // Chosen one by one, or written in one line; a label may have a comma in it.
      const parts = a.selected?.length
        ? said
        : f.options?.some((o) => [o.value, o.label].includes(first.trim()))
          ? [first.trim()]
          : first.split(/[,\n]/).filter((v) => v.trim() !== "");
      const values = [...new Set(parts.map(chosen))];
      range(values.length, " of them");
      return values;
    }
  }
}

/** What the server gets for a person's answers, or what is wrong with them. */
export function fillForm(
  fields: readonly FormField[],
  answers: Extract<QuestionAnswer, { answers: unknown }>["answers"],
): { content: FormContent } | { issues: FormIssue[] } {
  const issues: FormIssue[] = [];
  const out: [string, FormContent[string]][] = [];
  for (const f of fields) {
    const given = Object.hasOwn(answers, f.name) ? answers[f.name] : undefined;
    try {
      const v = entered(f, given ?? {});
      if (v !== undefined) out.push([f.name, v]);
      else if (f.required) issues.push({ field: f.name, message: "required" });
    } catch (e) {
      if (!isString(e)) throw e;
      issues.push({ field: f.name, message: e });
    }
  }
  return issues.length ? { issues } : { content: Object.fromEntries(out) };
}
