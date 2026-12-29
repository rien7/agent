/**
 * What each installed plugin has and how each of its parts stands, as plain
 * data (`Agent.plugins()`), and each change to it (`Agent.on`, `kind:
 * "plugin"`). Facts only: a fixed vocabulary of states and reasons. What to
 * call them and what to show is the host's.
 *
 * The two agree: a listener that hears of a change finds it in the snapshot
 * already.
 */

import { TrustError, type TrustSubject } from "./trust.ts";

/**
 * How a part stands.
 * - `starting`: being started (an MCP server connecting).
 * - `ready`: in use.
 * - `idle`: known, not running (an MCP server not needed yet, or closed for want of calls); the next use starts it.
 * - `disconnected`: was ready, went away; the next use tries again.
 * - `failed`: could not be started or read. What is known of it stays: a server's tools are listed, and calls to them fail at once until `retryAt`.
 * - `off`: the host's policy turned it off.
 * - `needs_login`: the server wants a login (OAuth) and there is none it takes: a person logs in through the host (`Agent.login`). Calls to its tools fail until then.
 * - `needs_approval`: what the server would run is not approved (`Agent.trustSubject`, `Agent.trust`). It is not started, and the agent has none of its tools.
 * - `needs_setup`: something the host has to give is missing (`missing`).
 * - `unsupported`: the plugin has it; the kit does not run it.
 */
export type PartState =
  | "starting"
  | "ready"
  | "idle"
  | "disconnected"
  | "failed"
  | "off"
  | "needs_login"
  | "needs_approval"
  | "needs_setup"
  | "unsupported";

/** Why a part is not `ready`, or not all of it is. */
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
  /** Its tools' names are taken by another part. On a part that is not `failed`: only those are left out (`message`). */
  | "name_clash"
  /** Used by mount point, a tool or a prompt of it has a field called as the parameter for them: it is left out (`message`). */
  | "field_clash"
  /** A skill folder that could not be read as a skill. */
  | "skill_invalid"
  /** No person approved what it would run, as it is now (`TrustStore`). */
  | "untrusted"
  /** The host's policy (`PluginPolicy`). */
  | "policy"
  /** A kind of part the kit does not run (hooks, commands, agents…). */
  | "unsupported";

/** A part as its plugin says it is now (`PluginContext.status`). */
export interface PartFacts {
  /** What kind of part: `mcp`, `tool`, `skill`, `instructions`, `manifest`, or the component's own (`hooks`, `commands`…). */
  kind: string;
  state: PartState;
  /** The part's own name (a server's, a skill's), when it has one. */
  name?: string;
  reason?: PartReason;
  /** What went wrong, as said (masked of tokens). */
  message?: string;
  /** Of a plugin used by mount point (`Mounts`): those this part is for, by id. */
  mounts?: readonly string[];
  /** For `needs_setup`: the names of what is missing. */
  missing?: readonly string[];
  /** For an MCP server: how many of its tools the agent has. */
  tools?: number;
  /** For an MCP server that has them: how many resources (with those by a template) the agent can read, and how many prompts a person can ask for. */
  resources?: number;
  prompts?: number;
  /** For `failed`: when the next use tries again, instead of failing at once (epoch milliseconds). */
  retryAt?: number;
}

/** A part, and since when it is as it is (epoch milliseconds). */
export interface PartStatus extends PartFacts {
  id: string;
  since: number;
  /** The host can have it connected to now (`Agent.reconnect`). */
  reconnectable?: true;
  /** A person can log in to it (`Agent.login`), and out (`Agent.logout`). */
  loginable?: true;
  /** It runs something that needs a person's approval, given or not (`Agent.trustSubject`). */
  trustable?: true;
  /** The host can send requests to its server, with its headers and login (`Agent.serverFetch`). */
  fetchable?: true;
}

/** A part, as what names it. */
export interface PartRef {
  plugin: string;
  /** The part's id. */
  id: string;
}

/** What came of `Agent.reconnect`: `ready`; `failed` (the part says why); `not_found`: no such part, or one that has no connection. */
export type ReconnectOutcome = "ready" | "failed" | "not_found";

/** A login a person has begun: they open `url`; where that leads them back to goes to `Agent.completeLogin`, with `state`. */
export interface LoginStart {
  url: string;
  /** Names this login. */
  state: string;
  /** Until when it can be completed (epoch milliseconds). */
  expiresAt: number;
}

export interface LoginOptions {
  /** Where the person's browser is sent back to, over the host's (`McpLoginOptions.redirectUrl`). */
  redirectUrl?: string;
}

/** What the host can have done to a part, as its plugin does it. */
export interface PartActions {
  /** Connect to it now. Rejects when it cannot be. */
  reconnect?: (() => Promise<void>) | undefined;
  /** Begin a login. `complete` takes where the browser was sent back to (or the code alone), and rejects with a `LoginError`. */
  login?:
    | ((
        o: LoginOptions,
      ) => Promise<LoginStart & { complete(given: string): Promise<void> }>)
    | undefined;
  logout?: (() => Promise<void>) | undefined;
  /** A request to the part's server: rejects with a `ServerFetchError`. */
  fetch?: ServerFetch | undefined;
  /** What it would run now; approve it; revoke that, and what it runs. Each rejects with a `TrustError`. */
  trust?:
    | {
        subject(): Promise<TrustSubject>;
        approve(o: TrustOptions): Promise<void>;
        revoke(): Promise<void>;
      }
    | undefined;
}

/** A person's approval: of the subject they saw, by its hash. */
export interface TrustOptions {
  hash: string;
  /** Who approves. Kept with it (`TrustRecord`). */
  by: string;
}

/**
 * Why a login did not come about.
 * - `not_found`: no such part, one with no login (or no store to keep it in), or no login of this `state`.
 * - `not_offered`: the server asks for no login, or for none the kit can do.
 * - `no_client`: its authorization server registers no clients: the host has to give one (`OAuthClient`).
 * - `expired`: it was not completed in time.
 * - `mismatch`: what was given is of another login. This one goes on.
 * - `refused`: the person, or the authorization server, said no.
 * - `failed`: something could not be reached or written.
 * - `host_only`: a plugin asked. Logins are a person's, through the host.
 */
export type LoginProblem =
  | "not_found"
  | "not_offered"
  | "no_client"
  | "expired"
  | "mismatch"
  | "refused"
  | "failed"
  | "host_only";

/** A login that did not come about. The message has no token, code or secret. */
export class LoginError extends Error {
  constructor(
    readonly reason: LoginProblem,
    message: string,
  ) {
    super(message);
  }
}

/**
 * A request to a part's server, as `fetch` takes one. A path is of the
 * server's URL; any other origin is refused. Redirects are not followed: a
 * 3xx is the answer.
 */
export type ServerFetch = (
  url: string | URL,
  init?: RequestInit,
) => Promise<Response>;

/**
 * Why a request to a part's server was not sent, or not answered by it.
 * - `not_found`: no such part, or one with no server over HTTP.
 * - `elsewhere`: the URL is of another origin than the server's. Its headers and login go there alone.
 * - `needs_login`: the server wants a login, or more than the login allows (`Agent.login`).
 * - `unsettled`: the login could not be refreshed or read for now. It is kept: try again.
 * - `host_only`: a plugin asked, through an agent it spawned.
 */
export type ServerFetchProblem =
  | "not_found"
  | "elsewhere"
  | "needs_login"
  | "unsettled"
  | "host_only";

/** A request to a part's server that did not come about. The message has no token or secret. */
export class ServerFetchError extends Error {
  constructor(
    readonly reason: ServerFetchProblem,
    message: string,
  ) {
    super(message);
  }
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
  set(
    plugin: string,
    id: string,
    facts: PartFacts | null,
    actions?: PartActions | PartActions["reconnect"],
  ): void;
  reconnect(part: PartRef): Promise<ReconnectOutcome>;
  login(part: PartRef, options?: LoginOptions): Promise<LoginStart>;
  completeLogin(state: string, given: string): Promise<void>;
  logout(part: PartRef): Promise<void>;
  fetch(
    part: PartRef,
    url: string | URL,
    init?: RequestInit,
  ): Promise<Response>;
  trustSubject(part: PartRef): Promise<TrustSubject>;
  trust(part: PartRef, options: TrustOptions): Promise<void>;
  untrust(part: PartRef): Promise<void>;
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
  const actionsOf = new Map<string, PartActions>();
  /** Logins begun and not completed, by `state`. */
  const logins = new Map<
    string,
    { expiresAt: number; complete(given: string): Promise<void> }
  >();
  const refKey = (plugin: string, id: string) => JSON.stringify([plugin, id]);
  const trustOf = ({ plugin, id }: PartRef) => {
    const trust = actionsOf.get(refKey(plugin, id))?.trust;
    if (!trust)
      throw new TrustError(
        "not_found",
        `${plugin} ${id} runs nothing that needs approval`,
      );
    return trust;
  };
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
    set(plugin, id, facts, given) {
      const p = of(plugin);
      const actions =
        typeof given === "function" ? { reconnect: given } : given;
      if (facts && actions) actionsOf.set(refKey(plugin, id), actions);
      else actionsOf.delete(refKey(plugin, id));
      const had = p.parts.get(id);
      if (!facts) {
        if (!had) return;
        p.parts.delete(id);
        emit({ kind: "plugin", plugin, id, part: null });
        return;
      }
      const { since: _, id: __, ...was } = had ?? ({} as Partial<PartStatus>);
      const is = {
        ...facts,
        ...(actions?.reconnect ? { reconnectable: true as const } : {}),
        ...(actions?.login ? { loginable: true as const } : {}),
        ...(actions?.trust ? { trustable: true as const } : {}),
        ...(actions?.fetch ? { fetchable: true as const } : {}),
      };
      if (had && JSON.stringify(was) === JSON.stringify(is)) return;
      const part: PartStatus = { id, ...is, since: now() };
      p.parts.set(id, part);
      emit({ kind: "plugin", plugin, id, part: { ...part } });
    },
    async reconnect({ plugin, id }) {
      const reconnect = actionsOf.get(refKey(plugin, id))?.reconnect;
      if (!reconnect) return "not_found";
      try {
        await reconnect();
        return "ready";
      } catch {
        return "failed";
      }
    },
    async login({ plugin, id }, options = {}) {
      const login = actionsOf.get(refKey(plugin, id))?.login;
      if (!login)
        throw new LoginError("not_found", `${plugin} ${id} has no login`);
      const { url, state, expiresAt, complete } = await login(options);
      // Those over for as long as they were open are forgotten; until then a late one is told so.
      for (const [s, l] of logins)
        if (now() - l.expiresAt > expiresAt - now()) logins.delete(s);
      logins.set(state, { expiresAt, complete });
      return { url, state, expiresAt };
    },
    async completeLogin(state, given) {
      const l = logins.get(state);
      if (!l) throw new LoginError("not_found", "no login of this state");
      if (now() >= l.expiresAt) {
        logins.delete(state);
        throw new LoginError("expired", "the login was not completed in time");
      }
      try {
        await l.complete(given);
        logins.delete(state);
      } catch (e) {
        // What may still go well can be tried again.
        if (
          e instanceof LoginError &&
          e.reason !== "mismatch" &&
          e.reason !== "failed"
        )
          logins.delete(state);
        throw e;
      }
    },
    async logout({ plugin, id }) {
      const logout = actionsOf.get(refKey(plugin, id))?.logout;
      if (!logout)
        throw new LoginError("not_found", `${plugin} ${id} has no login`);
      await logout();
    },
    async fetch({ plugin, id }, url, init) {
      const fetch = actionsOf.get(refKey(plugin, id))?.fetch;
      if (!fetch)
        throw new ServerFetchError(
          "not_found",
          `${plugin} ${id} has no server to send to`,
        );
      return fetch(url, init);
    },
    trustSubject: async (part) => trustOf(part).subject(),
    trust: async (part, options) => trustOf(part).approve(options),
    untrust: async (part) => trustOf(part).revoke(),
    list: () =>
      [...plugins].map(([plugin, p]) => ({
        plugin,
        ...(p.about ? { about: { ...p.about } } : {}),
        parts: [...p.parts.values()].map((x) => ({ ...x })),
      })),
  };
}
