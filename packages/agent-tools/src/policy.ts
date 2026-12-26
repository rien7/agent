/**
 * Policies: checks around every call. `before` may let a call through, deny
 * it, or hold it for someone's answer (a confirmation); the host's `ask`
 * decides what holding means. A deny from any policy wins: holds are asked
 * only when none denies, in order. `after` sees every outcome.
 *
 * Pure: no IO.
 */

import type { ToolResult } from "./result.ts";
import type { Effect, Tool } from "./tool.ts";

export interface CallInfo {
  id: string;
  tool: string;
  parent?: string;
  /** The validated input. */
  input: unknown;
}

export type Verdict =
  | { allow: true }
  | { deny: string }
  | {
      hold: {
        reason: string;
        details?: unknown;
        /** Ask every time: no lasting grant answers it. */
        everyTime?: boolean;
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
}): ToolPolicy<S> {
  return {
    id: "hold-when",
    before: (call, tool, scope) =>
      (!options.when || options.when(scope)) && options.match(tool, call)
        ? {
            hold: {
              reason: options.reason,
              ...(options.everyTime ? { everyTime: true } : {}),
            },
          }
        : allow,
  };
}
