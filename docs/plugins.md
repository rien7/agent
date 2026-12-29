# Plugins

`@rien7/agent/kit` and `@rien7/agent/kit/external`: what an agent is given as plugins, how a plugin directory is loaded, how each part stands, and what the host decides about them. A plugin is code (`AgentPlugin`, the kit's own `memory`, `crew`…) or a directory in a common layout (Agent Plugins, Claude's, Codex's), whose MCP servers the kit serves itself. `kit.md` has the plugin API; this is the design around it.

## Decisions

1. **A plugin directory is read, resolved, then loaded, and one bad part does not stop the rest.**
   - **Read** (`loadPlugin`): the manifest and where each part is. Only a manifest that cannot be read, or a name that is not valid, fails the load (`PluginLoadError`, with its `reason`). `loadPlugins` lists such a folder as a plugin of the folder's name that gives nothing and says why.
   - **Resolve**: each server's `${…}` from the host's `env` (and `${PLUGIN_DATA}` from `dataDir`), and the host's policy. A server whose spec is malformed, whose transport the kit does not speak, or that needs a value it does not have is left out. So is a path that leads outside the plugin, at the narrowest part it concerns (a skill folder, the servers file, the instructions).
   - **Load** (`setup`, when an agent is assembled): servers connect at once, each on its own; one that cannot is `failed` and the others serve. A skill folder that is not a skill is `failed`; the others are read.
   - The parts known before setup are on the plugin (`LoadedPlugin.parts`), so a host can show them before any agent runs.
2. **How each part stands is data.** A plugin says how each of its parts stands (`ctx.status(id, facts)`), as it says its work (`ctx.work`). The agent lists every installed plugin with its parts (`agent.plugins()`) and tells each change through `agent.on` (`kind: "plugin"`). A listener that hears of a change finds it in the snapshot already. States and reasons are a fixed vocabulary (below); what to call them and what to show is the host's. A crew's workers tell theirs as `worker` events.
3. **The plugin says how its servers start; the host says the rest.** A manifest owns a server's launch: command, arguments, URL, which environment values it needs. The host's `PluginPolicy` owns whether the agent has the plugin, each server, each tool and each skill, what a call does (`effects`), when a person is asked (`ask`), whether tools are carried or found (`exposure`), and how long a call may take.
4. **Policies come in layers, and no layer widens another.** A host may give several (its own, a person's settings, a project's). Each field takes the strictest value among the layers that set it, whatever their order; a field none sets keeps what the plugin or the server says. A single layer may say a tool does less than its annotations (`effects`): that is a person's setting like any other, and the strictest of the layers that say anything wins.
5. **What the kit does not run is listed, not dropped.** Hooks, commands, agents, LSP servers, output styles, apps, monitors, themes, workflows, channels, `userConfig` and `bin/` are found by manifest key and by their usual files, and listed `unsupported`. Nothing of theirs runs.
6. **Agent Plugins is the layout; Claude's and Codex's are read as dialects.** `plugin.json` at the root, `skills/<name>/SKILL.md`, `mcp.json` at the root; `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json` and `.mcp.json` too. Names follow Agent Plugins (letters, digits, hyphens and dots); a dot becomes a hyphen in tool and skill names. Transports: `stdio` and streamable HTTP (`http`, `streamable-http`). The manifest's `skills`, `mcpServers` and `instructions` may point elsewhere (Claude's and Codex's), inside the plugin.
7. **Each server's tools are a set of their own.** Its exposure is the policy's, else `discover` when it has more than `kitDefaults.mcp.discoverAbove` tools (found through the catalog, not carried by every session). Its own instructions (`initialize`) join the plugin's, cut to `kitDefaults.mcp.instructionsChars`.
8. **Marketplaces, installing and updating are the host's.** The kit reads a directory that is there. Where it came from, at which revision, and whether a person trusts it, are not its business yet (see "Not yet").

## States

| State | What it means |
| --- | --- |
| `starting` | being started (a server connecting) |
| `ready` | in use; a server says how many of its tools the agent has (`tools`) |
| `disconnected` | was ready, went away; the next call connects again |
| `failed` | could not be started or read; left out |
| `off` | the host's policy turned it off |
| `needs_setup` | something the host has to give is missing (`missing`: the names) |
| `unsupported` | the plugin has it; the kit does not run it |

Reasons: `manifest_unreadable`, `name_invalid`, `path_outside`, `spec_invalid`, `transport_unsupported`, `missing_env`, `connect_failed`, `name_clash` (another server has a tool of that name), `skill_invalid`, `policy`, `unsupported`. Messages are masked of token-shaped strings.

Part ids: `server:<name>`, `skill:<name>` (the plugin's own name for it), `instructions`, `mcp` (the servers file), `skills:<path>`, `manifest` (a folder that is not a plugin), and the component's kind for what is unsupported. A part's `since` is when it last changed.

## Policy

```ts
loadPlugins(dir, {
  env,
  policy: (plugin) => [hostDefaults, settings[plugin], project[plugin]],
})
```

| Field | Layers combine to |
| --- | --- |
| `enabled` (plugin) | off if any says off: listed, every part `off`, nothing given |
| `skills: { only?, deny? }` | every filter applies |
| `allServers`, `servers[name]` | a server's policy is every layer's `allServers` and its own entry |
| `enabled` (server) | off if any says off |
| `tools: { only?, deny? }` | every filter applies |
| `effects: { tool: effect }` | the most severe any layer sets; none: the annotations |
| `ask: never \| writes \| always` | the strictest. `writes` holds every call that is not `read`, `always` every call, on top of every other policy (a hold goes to `approve` like any other) |
| `exposure` | `discover` if any says so |
| `timeoutMs` | the least |

`effects` and `timeoutMs` as options of `loadPlugin` and `mcpPlugin` are one more layer.

## Not yet

In the order they build on each other:

1. **Connections.** A tool list kept in the host's store, so a server connects at its first call and the catalog searches it without connecting; a server that failed fails fast for a while; idle servers closed, never one with a call in flight or held; `tools/list_changed`; connections shared by agents with the same spec (a pool the host gives, opt-in, never one with a working directory of its own). A failed call says whether it may have run.
2. **Credentials.** A store the host gives, and an OAuth provider that only says that a login is needed (`needs_login`): the host owns the browser and the callback; one login per server URL for every agent. Signing in widens what the agent may do, so a person starts it, never a tool.
3. **Trust.** What a plugin runs (a stdio command, later anything else) is run once a person approved that exact content; an edit needs approving again; what is not approved is skipped and listed, not queued.
4. **Skills.** Who may use one (`model`, `user`, both), arguments, paths that make it relevant, and a catalog budget relative to the window. A skill's tool list only narrows what the agent may do.
5. **Elicitation and resources.** A server's question during a call goes to `approve` (`kind: "question"`), its timeout paused while a person answers; resources as refs the context resolves.

Hooks stay out until there is a way to run them that keeps "constraints in code": as tool and turn policies, under the same trust as any command a plugin runs.
