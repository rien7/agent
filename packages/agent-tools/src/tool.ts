/**
 * A tool: a name, a description of its mechanism, an input schema, what it
 * does to the world, and a handler. `defineTool` checks the definition once;
 * `invoke` (`call.ts`) runs calls.
 *
 * `scope` is the host's: who the call is for (an agent, a conversation, a
 * turn, an attribution). The binding that serves the tool supplies it; a
 * tool never reads identity from its input.
 *
 * Pure: no IO.
 */

import { toolDefaults } from "./defaults.ts";
import type { ToolResult } from "./result.ts";
import type { InferShape, ObjectSchema, Shape } from "./schema.ts";

/** What a call does to the world. */
export type Effect = "read" | "write" | "destructive";

/** Which way a call moves what the agent may do afterwards. */
export type Leeway = "narrows" | "widens";

/**
 * Facts about one call, for whoever watches calls (`ToolEvent.facts`): ids,
 * keys, counts, versions. Never the content itself.
 */
export type Facts = Readonly<
  Record<string, string | number | boolean | null | readonly string[]>
>;

export interface ToolContext<S> {
  /**
   * `key`: the host's key for this piece of work (the same when the call is
   * done again, as after a restart); pass it to a system that takes
   * idempotency keys.
   */
  call: { id: string; tool: string; parent?: string; key?: string };
  scope: S;
  /** Aborts on the runtime's cancel, the tool's timeout, or the server closing. */
  signal: AbortSignal;
  /**
   * The call waits for something that is not its own time (a person, say):
   * its timeout, and that of the call it was made in, stands still until
   * what this returns is called. `invoke` gives it.
   */
  pause?(): () => void;
  /** Call another tool through the same pipeline (validation, policies, events): for tools that dispatch. */
  invoke(tool: Tool<S>, input: unknown): Promise<ToolResult>;
}

export interface Tool<S = unknown> {
  readonly name: string;
  /** For people: shown where the call is reported. */
  readonly title?: string;
  readonly description: string;
  // biome-ignore lint/suspicious/noExplicitAny: input types vary per tool
  readonly input: ObjectSchema<any>;
  readonly effect: Effect;
  /** Calling twice with the same input does what calling once does. */
  readonly idempotent?: boolean;
  /** Reaches outside the host (sends a message, calls a third party). */
  readonly external?: boolean;
  /**
   * Whether a call narrows or widens what the agent may do: pausing it
   * narrows, resuming or a bigger budget widens. By its (checked) input when
   * a function; one that needs the present value (is this budget a raise?)
   * reads it itself. Absent or undefined: neither. See `holdWidening`.
   */
  readonly leeway?:
    | Leeway
    // biome-ignore lint/suspicious/noExplicitAny: input types vary per tool
    | ((input: any) => Leeway | undefined | Promise<Leeway | undefined>);
  /**
   * What makes two calls the same piece of work, for the host's receipts
   * (default: the same input); `false`: every call is new work (a read that
   * moves on, an append meant twice), so the host keeps no receipt.
   */
  // biome-ignore lint/suspicious/noExplicitAny: input types vary per tool
  readonly callKey?: false | ((input: any, scope: S) => string);
  /**
   * The scope of one call, by its checked input: for a tool with an input
   * that says what the call is for. The policies, the host's ask, the
   * handler and the calls it makes have this one. Returns an `S`.
   */
  // biome-ignore lint/suspicious/noExplicitAny: input types vary per tool
  readonly scopeFor?: (input: any, scope: S) => unknown;
  /**
   * Runs other tools through `ctx.invoke` (a catalog's call tool): its own
   * call skips the `before` policies, the inner call meets them.
   */
  readonly dispatches?: boolean;
  /** Most characters of text the model reads; a longer result is cut, and kept whole where the host says (`CallOptions.spill`). Default: toolDefaults.tool.maxChars. */
  readonly maxChars?: number;
  /** A call taking longer fails `timeout`. Default: toolDefaults.tool.timeoutMs. */
  readonly timeoutMs?: number;
  /**
   * Facts about a finished call for its `ended` event (the key it wrote,
   * how many hits it found). `input` is masked as in the events; `scope` is
   * the call's (`scopeFor`). A throw or undefined gives none.
   */
  readonly observe?: (
    // biome-ignore lint/suspicious/noExplicitAny: input types vary per tool
    input: any,
    result: ToolResult,
    scope: S,
  ) => Facts | undefined;
  readonly run: (
    // biome-ignore lint/suspicious/noExplicitAny: input types vary per tool
    input: any,
    ctx: ToolContext<S>,
  ) => Promise<ToolResult> | ToolResult;
}

export interface ToolSpec<Sh extends Shape, S>
  extends Omit<Tool<S>, "input" | "run"> {
  readonly input: ObjectSchema<InferShape<Sh>, Sh>;
  readonly run: (
    input: InferShape<Sh>,
    ctx: ToolContext<S>,
  ) => Promise<ToolResult> | ToolResult;
}

export const NAME = /^[A-Za-z0-9_-]{1,64}$/;
export const DESCRIPTION_MAX = 2000;
export const DEFAULT_MAX_CHARS: number = toolDefaults.tool.maxChars;
/** Under the shortest common MCP client timeout (60 s). */
export const DEFAULT_TIMEOUT_MS: number = toolDefaults.tool.timeoutMs;

/** A tool, checked: a bad name, an empty or overlong description or a non-object input throws. */
export function defineTool<Sh extends Shape, S = unknown>(
  spec: ToolSpec<Sh, S>,
): Tool<S> {
  return check(spec as unknown as Tool<S>);
}

/** The same checks for a tool built without `defineTool` (an input from `fromStandard`, say). */
export function check<S>(tool: Tool<S>): Tool<S> {
  if (!NAME.test(tool.name)) throw new Error(`invalid tool name: ${tool.name}`);
  const d = tool.description.trim();
  if (d === "") throw new Error(`${tool.name}: empty description`);
  if (d.length > DESCRIPTION_MAX)
    throw new Error(
      `${tool.name}: description over ${DESCRIPTION_MAX} characters`,
    );
  if (tool.input.json().type !== "object")
    throw new Error(`${tool.name}: input must be an object schema`);
  return tool;
}

/** The same tool under another name (a namespace when installing, say); its description is unchanged. */
export function renamed<S>(tool: Tool<S>, name: string): Tool<S> {
  return check({ ...tool, name });
}
