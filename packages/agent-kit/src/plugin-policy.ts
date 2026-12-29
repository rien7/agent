/**
 * What a host allows of a plugin (`PluginPolicy`): which of its servers,
 * tools and skills the agent has, and on what terms. The plugin says how its
 * servers start; the host says the rest. Pure: no IO.
 *
 * Policies come in layers (the host's, a person's settings, a project's…).
 * Each field combines to the strictest value among the layers that set it,
 * whatever their order: no layer widens what another set. A field no layer
 * sets keeps what the plugin or the server says.
 */

import type { Effect } from "@rien7/agent-tools";

/** Names to keep (`only`) and to leave out (`deny`); both apply. */
export interface NameFilter {
  only?: readonly string[];
  deny?: readonly string[];
}

/**
 * When the kit asks a person before a call of a server's tools, besides
 * every other policy: `always`, every call; `writes`, every call that is not
 * `read`; `never`, no more than the other policies do.
 */
export type AskMode = "never" | "writes" | "always";

export interface ServerPolicy {
  /** False: the agent does not have this server. */
  enabled?: boolean;
  /** By the server's own tool names. */
  tools?: NameFilter;
  /** By the server's own tool names: what a call does, over its annotations. */
  effects?: Readonly<Record<string, Effect>>;
  ask?: AskMode;
  /** `discover`: found through the catalog, not carried by every session. */
  exposure?: "always" | "discover";
  /** Most a call may take. */
  timeoutMs?: number;
  /** False: no login (OAuth) for it; a 401 is a failure like any other. */
  auth?: false;
  /** False: the agent cannot read its resources. Nor can it where `ask` is `always`: reading one asks nobody. */
  resources?: false;
}

export interface PluginPolicy {
  /** False: the agent does not have the plugin: it is listed, every part `off`. */
  enabled?: boolean;
  /** By the plugin's own skill names (before its prefix); a server's prompt is `<server>-<prompt>`. */
  skills?: NameFilter;
  /** For every server of the plugin, under what `servers` says of each. */
  allServers?: ServerPolicy;
  /** By server name. */
  servers?: Readonly<Record<string, ServerPolicy>>;
}

/** A server's policy, the layers combined. */
export interface ServerTerms {
  enabled: boolean;
  /** Whether the agent has the server's tool of this name. */
  hasTool(name: string): boolean;
  /** Absent: as the server's annotations say. */
  effect(name: string): Effect | undefined;
  ask: AskMode;
  exposure?: "always" | "discover";
  timeoutMs?: number;
  /** Whether a person may log in to it. */
  auth: boolean;
  /** Whether the agent may read its resources. */
  resources: boolean;
}

/** A plugin's policy, the layers combined. */
export interface PluginTerms {
  enabled: boolean;
  hasSkill(name: string): boolean;
  server(name: string): ServerTerms;
}

const SEVERITY: Record<Effect, number> = { read: 0, write: 1, destructive: 2 };
const ASK: Record<AskMode, number> = { never: 0, writes: 1, always: 2 };

const filtered = (filters: readonly (NameFilter | undefined)[]) => {
  const set = filters.filter((f): f is NameFilter => f !== undefined);
  return (name: string) =>
    set.every(
      (f) => (!f.only || f.only.includes(name)) && !f.deny?.includes(name),
    );
};

/** The layers as one: each field at the strictest value any of them sets. */
export function pluginTerms(
  policy?: PluginPolicy | readonly PluginPolicy[],
): PluginTerms {
  const layers: readonly PluginPolicy[] =
    policy === undefined ? [] : Array.isArray(policy) ? policy : [policy];
  return {
    enabled: layers.every((l) => l.enabled !== false),
    hasSkill: filtered(layers.map((l) => l.skills)),
    server(name) {
      const s = layers.flatMap((l) =>
        [l.allServers, l.servers?.[name]].filter(
          (x): x is ServerPolicy => x !== undefined,
        ),
      );
      const timeouts = s.flatMap((x) =>
        x.timeoutMs === undefined ? [] : [x.timeoutMs],
      );
      const exposures = s.flatMap((x) => (x.exposure ? [x.exposure] : []));
      const ask = s.reduce<AskMode>(
        (a, x) => (x.ask && ASK[x.ask] > ASK[a] ? x.ask : a),
        "never",
      );
      return {
        enabled: s.every((x) => x.enabled !== false),
        hasTool: filtered(s.map((x) => x.tools)),
        effect(tool) {
          let e: Effect | undefined;
          for (const x of s) {
            const said = x.effects?.[tool];
            if (said && (e === undefined || SEVERITY[said] > SEVERITY[e]))
              e = said;
          }
          return e;
        },
        ask,
        auth: s.every((x) => x.auth !== false),
        resources: ask !== "always" && s.every((x) => x.resources !== false),
        ...(exposures.length
          ? {
              exposure: exposures.includes("discover")
                ? ("discover" as const)
                : ("always" as const),
            }
          : {}),
        ...(timeouts.length ? { timeoutMs: Math.min(...timeouts) } : {}),
      };
    },
  };
}
