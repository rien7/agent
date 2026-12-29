/**
 * What each installed plugin has and how each of its parts stands, as plain
 * data (`Agent.plugins()`), and each change to it (`Agent.on`, `kind:
 * "plugin"`). Facts only: a fixed vocabulary of states and reasons. What to
 * call them and what to show is the host's.
 *
 * The two agree: a listener that hears of a change finds it in the snapshot
 * already.
 */

/**
 * How a part stands.
 * - `starting`: being started (an MCP server connecting).
 * - `ready`: in use.
 * - `disconnected`: was ready, went away; the next use tries again.
 * - `failed`: could not be started or read; left out.
 * - `off`: the host's policy turned it off.
 * - `needs_setup`: something the host has to give is missing (`missing`).
 * - `unsupported`: the plugin has it; the kit does not run it.
 */
export type PartState =
  | "starting"
  | "ready"
  | "disconnected"
  | "failed"
  | "off"
  | "needs_setup"
  | "unsupported";

/** Why a part is not `ready`. */
export type PartReason =
  /** The manifest cannot be read, or is not an object. */
  | "manifest_unreadable"
  /** The manifest's name is not lowercase letters, digits and hyphens. */
  | "name_invalid"
  /** A path in the manifest leads outside the plugin. */
  | "path_outside"
  /** A server's spec is malformed (no command nor url, wrong types). */
  | "spec_invalid"
  /** A server's transport is one the kit does not speak. */
  | "transport_unsupported"
  /** `${VAR}`s with no value (`missing`). */
  | "missing_env"
  /** The connection or its tool list failed. */
  | "connect_failed"
  /** Its tools' names are taken by another part. */
  | "name_clash"
  /** A skill folder that could not be read as a skill. */
  | "skill_invalid"
  /** The host's policy (`PluginPolicy`). */
  | "policy"
  /** A kind of part the kit does not run (hooks, commands, agents…). */
  | "unsupported";

/** A part as its plugin says it is now (`PluginContext.status`). */
export interface PartFacts {
  /** What kind of part: `mcp`, `skill`, `instructions`, `manifest`, or the component's own (`hooks`, `commands`…). */
  kind: string;
  state: PartState;
  /** The part's own name (a server's, a skill's), when it has one. */
  name?: string;
  reason?: PartReason;
  /** What went wrong, as said (masked of tokens). */
  message?: string;
  /** For `needs_setup`: the names of what is missing. */
  missing?: readonly string[];
  /** For an MCP server: how many of its tools the agent has. */
  tools?: number;
}

/** A part, and since when it is as it is (epoch milliseconds). */
export interface PartStatus extends PartFacts {
  id: string;
  since: number;
}

/** What a plugin says about itself (`AgentPlugin.about`). */
export interface PluginAbout {
  description?: string;
  version?: string;
  /** Where it was loaded from, for a directory plugin. */
  dir?: string;
}

/** One installed plugin and its parts, in the order they were first said. */
export interface PluginStatus {
  plugin: string;
  about?: PluginAbout;
  parts: PartStatus[];
}

/** A part changed: `part` as it is now, null once the plugin no longer has it. */
export interface PluginActivity {
  kind: "plugin";
  plugin: string;
  id: string;
  part: PartStatus | null;
}

export interface PluginWatch {
  /** An installed plugin, before its setup. */
  installed(plugin: string, about?: PluginAbout): void;
  set(plugin: string, id: string, facts: PartFacts | null): void;
  list(): PluginStatus[];
}

/** Keep the plugins' parts, and say each change through `emit`. */
export function watchPlugins(
  now: () => number,
  emit: (e: PluginActivity) => void,
): PluginWatch {
  const plugins = new Map<
    string,
    { about?: PluginAbout; parts: Map<string, PartStatus> }
  >();
  const of = (plugin: string) => {
    let p = plugins.get(plugin);
    if (!p) {
      p = { parts: new Map() };
      plugins.set(plugin, p);
    }
    return p;
  };
  return {
    installed(plugin, about) {
      const p = of(plugin);
      if (about) p.about = about;
    },
    set(plugin, id, facts) {
      const p = of(plugin);
      const had = p.parts.get(id);
      if (!facts) {
        if (!had) return;
        p.parts.delete(id);
        emit({ kind: "plugin", plugin, id, part: null });
        return;
      }
      const { since: _, id: __, ...was } = had ?? ({} as Partial<PartStatus>);
      if (had && JSON.stringify(was) === JSON.stringify(facts)) return;
      const part: PartStatus = { id, ...facts, since: now() };
      p.parts.set(id, part);
      emit({ kind: "plugin", plugin, id, part: { ...part } });
    },
    list: () =>
      [...plugins].map(([plugin, p]) => ({
        plugin,
        ...(p.about ? { about: { ...p.about } } : {}),
        parts: [...p.parts.values()].map((x) => ({ ...x })),
      })),
  };
}
