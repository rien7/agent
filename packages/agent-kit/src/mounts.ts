/**
 * Mount points: places of the host's (an id, no more to the kit) that a
 * plugin is used at. A plugin at several is one set of tools with one more
 * parameter, whose values are the mount points that have it and are open. A
 * call is for the one it names: `TurnScope.mount` says which to the set's
 * `scope` (which finds the data or the instance of it), to every policy and
 * to whoever is asked.
 *
 * Everything is read at each turn and each call, so mount points come, go,
 * open and close while a session runs. Tools found through the catalog list
 * the values as they are when they are looked at. Those every session
 * carries take a plain string, checked at the call: a session's tools stay
 * as they are.
 */

import {
  type Checked,
  type JsonSchema,
  type Tool,
  ToolFailure,
  type ToolPolicy,
  withField,
} from "@rien7/agent-tools";
import { kitDefaults } from "./defaults.ts";
import type { MountPoint, Mounts, ToolSet, TurnScope } from "./types.ts";

// biome-ignore lint/suspicious/noExplicitAny: a tool on any scope
type AnyTool = Tool<any>;

export const mountName = (p: MountPoint) => p.name ?? p.id;

/** A parameter's name among these: `name`, else `at_<name>`, with `_` behind it as long as that is taken. */
export function freeName(name: string, taken: Iterable<string>): string {
  const has = new Set(taken);
  if (!has.has(name)) return name;
  let out = `at_${name}`;
  while (has.has(out)) out += "_";
  return out;
}

const fieldsOf = (tool: AnyTool) =>
  Object.keys((tool.input.json().properties as object | undefined) ?? {});

const list = (points: readonly MountPoint[]) =>
  points.map(mountName).join(", ");

/** The parameter that says which mount point a call is for, as this tool has it. */
export const mountParam = (
  tool: AnyTool,
  param: string,
  /** Fields it has beside those its schema names (`ToolSet.mounts`). */
  more: readonly string[] = [],
) => freeName(param, [...fieldsOf(tool), ...more]);

/** Whether the parameter is called this for some tool (`freeName`), or for this one before its fields changed. */
const aParam = (name: string, param: string) =>
  name === param ||
  (name.startsWith(`at_${param}`) && /^_*$/.test(name.slice(3 + param.length)));

/** `tool` with the parameter: it is taken off before the tool sees its input, and the call's scope has it (`mount`). */
export function mountedTool(
  tool: AnyTool,
  o: {
    param: string;
    /** Fields it has beside those its schema names. */
    fields?: readonly string[] | undefined;
    about: string;
    /** `one`: every call is for one; `label`: a call may name one. */
    as: "one" | "label";
    /** Those it can be called for, as they are now. */
    choices: () => readonly MountPoint[];
    /** Sessions carry its schema: it names no values. */
    carried: boolean;
  },
): AnyTool {
  const { choices } = o;
  const param = mountParam(tool, o.param, o.fields);
  const own = (input: Record<string, unknown>) => {
    const { [param]: _, ...rest } = input;
    return rest;
  };
  const at = (input: Record<string, unknown>) =>
    choices().find((p) => mountName(p) === input[param])?.id;
  const json = (): JsonSchema | undefined => {
    if (o.carried)
      return {
        type: "string",
        description:
          o.as === "one"
            ? `${o.about} Needed where several are open.`
            : `${o.about} Optional.`,
      };
    const names = choices().map(mountName);
    return names.length === 0
      ? undefined
      : { type: "string", enum: names, description: o.about };
  };
  const check = (
    given: unknown,
    others: Readonly<Record<string, unknown>>,
  ): Checked<unknown> => {
    const all = choices();
    // Without any, a policy says so (`mountPolicy`), whatever was given.
    if (o.as === "one" && all.length === 0)
      return { ok: true, value: undefined };
    // Named as it was before the tool's fields changed, or as another's is: it is not left out.
    const stray =
      given === undefined && o.as === "one"
        ? Object.keys(others).find((k) => aParam(k, o.param))
        : undefined;
    if (stray !== undefined)
      return {
        ok: false,
        issues: [
          {
            path: "",
            message: `required: this field, not ${stray}, says which ${o.param} the call is for; one of ${list(all)}`,
          },
        ],
      };
    if (given === undefined)
      return o.as === "label" || all.length === 1
        ? {
            ok: true,
            value: o.as === "one" ? mountName(all[0] as MountPoint) : undefined,
          }
        : {
            ok: false,
            issues: [{ path: "", message: `required: one of ${list(all)}` }],
          };
    return all.some((p) => mountName(p) === given)
      ? { ok: true, value: given }
      : {
          ok: false,
          issues: [
            {
              path: "",
              message: all.length
                ? `not one it can be used for now: one of ${list(all)}`
                : "there is none now",
            },
          ],
        };
  };
  const { leeway, callKey, observe } = tool;
  return {
    ...tool,
    input: withField(tool.input, {
      name: param,
      json,
      required: () => !o.carried && o.as === "one" && choices().length > 1,
      check,
    }),
    scopeFor: (input, scope) => {
      const { mount: _, ...rest } = scope as TurnScope;
      const mount = at(input);
      // No policy sees one that dispatches.
      if (mount === undefined && o.as === "one" && tool.dispatches)
        throw new ToolFailure("denied", noMount(o.param));
      return mount === undefined ? rest : { ...rest, mount };
    },
    ...(typeof leeway === "function"
      ? { leeway: (input: Record<string, unknown>) => leeway(own(input)) }
      : {}),
    // The same call for two mount points is two.
    ...(callKey
      ? {
          callKey: (input: Record<string, unknown>, scope: unknown) =>
            JSON.stringify([
              input[param] ?? null,
              callKey(own(input), scope as never),
            ]),
        }
      : {}),
    observe: (input, result, scope) => {
      const facts = observe?.(
        input !== null && typeof input === "object" ? own(input) : input,
        result,
        scope,
      );
      const { mount } = scope as TurnScope;
      return mount === undefined ? facts : { ...facts, mount };
    },
    run: (input, ctx) => tool.run(own(input), ctx),
  };
}

/** The mount points as last read, and who is at which. */
export interface MountState {
  param: string;
  about: string;
  /** Read them again. True: they are not what they were. Throws when what the host gives cannot be. */
  read(): boolean;
  /** Whether the plugin (`host`: the host's own tools) is used by mount point. */
  by(plugin: string): boolean;
  /** Those the plugin is at. */
  of(plugin: string): readonly MountPoint[];
  /** What the model calls one; its id where there is no such one now. */
  name(id: string): string;
}

export function mountState(m: Mounts, installed: Iterable<string>): MountState {
  const param = m.param ?? kitDefaults.mounts.param;
  if (!/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(param))
    throw new Error(`mounts: no parameter can be named ${param}`);
  const known = new Set([...installed, "host"]);
  const plugins = new Set(m.plugins);
  // A name that is nobody's would leave the plugin that was meant without its mount points.
  for (const p of plugins)
    if (!known.has(p)) throw new Error(`mounts: there is no plugin ${p}`);
  let points: readonly MountPoint[] = [];
  let seen: string | undefined;
  return {
    param,
    about: m.about ?? kitDefaults.mounts.about(param),
    read() {
      const now = m.points().map((p) => ({ ...p, plugins: [...p.plugins] }));
      for (const [what, of] of [
        ["have the id", (p: MountPoint) => p.id],
        ["are named", mountName],
      ] as const) {
        const had = new Set<string>();
        for (const p of now) {
          if (!of(p)) throw new Error("mounts: a mount point without a name");
          if (had.has(of(p)))
            throw new Error(`two mount points ${what} ${of(p)}`);
          had.add(of(p));
        }
      }
      const text = JSON.stringify(now);
      if (text === seen) return false;
      seen = text;
      points = now;
      return true;
    },
    by: (plugin) => plugins.has(plugin),
    of: (plugin) =>
      plugins.has(plugin)
        ? points.filter((p) => p.plugins.includes(plugin))
        : [],
    name: (id) => {
      const p = points.find((x) => x.id === id);
      return p ? mountName(p) : id;
    },
  };
}

/** How a set's tools are used by mount point; null: they are not. */
export function mountsOf(
  state: MountState | null,
  set: ToolSet,
  giver: string,
): {
  as: "one" | "label";
  /** Those a tool can be called for; `closed`: also those that are not open. */
  choices(tool: string, closed?: boolean): readonly MountPoint[];
} | null {
  const as = set.mounts?.as ?? "one";
  if (!state?.by(giver) || as === "none") return null;
  return {
    as,
    choices: (tool, closed = false) =>
      state
        .of(giver)
        .filter(
          (p) => (closed || p.open) && (set.mounts?.has?.(tool, p.id) ?? true),
        ),
  };
}

/** Before any other policy, so that nobody is asked about a call that no open mount point has. */
export const mountPolicy = (
  param: string,
  /** Whether each call of the tool is for one. */
  needs: (tool: string) => boolean,
): ToolPolicy<TurnScope> => ({
  id: "mounts",
  before: (call, _tool, scope) =>
    needs(call.tool) && scope.mount === undefined
      ? { deny: noMount(param) }
      : { allow: true },
});

const noMount = (param: string) =>
  `this tool cannot be used now: no open ${param} has it`;
