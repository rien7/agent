/**
 * Policies: checks around every call. `before` may let a call through, deny
 * it, or hold it for someone's answer (a confirmation); the host's `ask`
 * decides what holding means. A deny from any policy wins: holds are asked
 * only when none denies, in order. `after` sees every outcome.
 *
 * Pure: no IO.
 */

import { toolDefaults } from "./defaults.ts";
import type { ToolResult } from "./result.ts";
import type { Effect, Tool } from "./tool.ts";

export interface CallInfo {
  id: string;
  tool: string;
  parent?: string;
  /** The validated input. */
  input: unknown;
}

/**
 * What follows an allowing answer to a held call. `on_answer`: the host runs
 * the call itself and tells the agent the outcome, where it can; absent, the
 * agent calls again. Only for calls whose input is complete on its own.
 */
export type ApplyHold = "on_answer";

export type Verdict =
  | { allow: true }
  | { deny: string }
  | {
      hold: {
        reason: string;
        details?: unknown;
        /** Ask every time: no lasting grant answers it. */
        everyTime?: boolean;
        /**
         * A lasting grant is for this tool with this alone: an id of what the
         * policy knows the call to be for (from its scope, say). One for
         * another, or for the tool everywhere, does not answer it. Null, ""
         * or undefined (the call is for none): ask every time. So a policy
         * that copies a hold leaves the key out where the hold has none.
         */
        onlyFor?: string | null | undefined;
        apply?: ApplyHold;
      };
    };

export interface ToolPolicy<S> {
  readonly id: string;
  before?(call: CallInfo, tool: Tool<S>, scope: S): Verdict | Promise<Verdict>;
  after?(
    call: CallInfo,
    tool: Tool<S>,
    scope: S,
    result: ToolResult,
  ): void | Promise<void>;
}

export const allow: Verdict = { allow: true };

/** Deny tools whose name matches, with a reason. */
export function denyNames<S = unknown>(
  rules: readonly { match: RegExp; reason: string }[],
): ToolPolicy<S> {
  return {
    id: "deny-names",
    before: (call) => {
      const rule = rules.find((r) => r.match.test(call.tool));
      return rule ? { deny: rule.reason } : allow;
    },
  };
}

/** Only tools with these effects (and, unless allowed, not external ones) while `when(scope)` holds. */
export function onlyEffects<S>(options: {
  effects: readonly Effect[];
  external?: boolean;
  when?: (scope: S) => boolean;
  reason: string;
}): ToolPolicy<S> {
  return {
    id: "only-effects",
    before: (_call, tool, scope) => {
      if (options.when && !options.when(scope)) return allow;
      if (!options.effects.includes(tool.effect))
        return { deny: options.reason };
      if (tool.external && !options.external) return { deny: options.reason };
      return allow;
    },
  };
}

/** Hold matching calls for an answer while `when(scope)` holds. */
export function holdWhen<S>(options: {
  match: (tool: Tool<S>, call: CallInfo) => boolean;
  when?: (scope: S) => boolean;
  reason: string;
  /** Ask every time: no lasting grant answers it. */
  everyTime?: boolean;
  /** What a lasting grant is limited to, by the call's scope. Nothing: ask every time. */
  onlyFor?: (scope: S, call: CallInfo) => string | null | undefined;
  /** Run the call once it is allowed, instead of having the agent call again. */
  apply?: ApplyHold;
}): ToolPolicy<S> {
  return {
    id: "hold-when",
    before: (call, tool, scope) =>
      (!options.when || options.when(scope)) && options.match(tool, call)
        ? {
            hold: {
              reason: options.reason,
              ...(options.everyTime ? { everyTime: true } : {}),
              ...(options.onlyFor
                ? { onlyFor: options.onlyFor(scope, call) ?? null }
                : {}),
              ...(options.apply ? { apply: options.apply } : {}),
            },
          }
        : allow,
  };
}

/**
 * Hold every call its tool says widens what the agent may do (`Tool.leeway`),
 * each time: no lasting grant answers it. Tools that say nothing, and calls
 * that narrow, pass.
 */
export function holdWidening<S>(
  options: {
    /** Default: toolDefaults.holdWidening.reason. */
    reason?: string;
    apply?: ApplyHold;
  } = {},
): ToolPolicy<S> {
  return {
    id: "hold-widening",
    before: async (call, tool) => {
      const { leeway } = tool;
      const way =
        typeof leeway === "function" ? await leeway(call.input) : leeway;
      return way === "widens"
        ? {
            hold: {
              reason: options.reason ?? toolDefaults.holdWidening.reason,
              everyTime: true,
              ...(options.apply ? { apply: options.apply } : {}),
            },
          }
        : allow;
    },
  };
}
