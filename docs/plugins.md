# Plugins

`@rien7/agent/kit` and `@rien7/agent/kit/external`: what an agent is given as plugins, how a plugin directory is loaded, how each part stands, and what the host decides about them. A plugin is code (`AgentPlugin`, the kit's own `memory`, `crew`…) or a directory in a common layout (Agent Plugins, Claude's, Codex's), whose MCP servers the kit serves itself. `kit.md` has the plugin API; this is the design around it.

## Decisions

1. **A plugin directory is read, resolved, then loaded, and one bad part does not stop the rest.**
   - **Read** (`loadPlugin`): the manifest and where each part is. Only a manifest that cannot be read, or a name that is not valid, fails the load (`PluginLoadError`, with its `reason`). `loadPlugins` lists such a folder as a plugin of the folder's name that gives nothing and says why.
   - **Resolve**: each server's `${…}` from the host's `env` (and `${PLUGIN_DATA}` from `dataDir`), and the host's policy. A server whose spec is malformed, whose transport the kit does not speak, or that needs a value it does not have is left out. So is a path that leads outside the plugin, at the narrowest part it concerns (a skill folder, the servers file, the instructions).
   - **Load** (`setup`, when an agent is assembled): servers whose tools are not known yet connect at once, each on its own (decision 8); one that cannot is `failed` and the others serve. A skill folder that is not a skill is `failed`; the others are read.
   - The parts known before setup are on the plugin (`LoadedPlugin.parts`), so a host can show them before any agent runs.
2. **How each part stands is data.** A plugin says how each of its parts stands (`ctx.status(id, facts)`), as it says its work (`ctx.work`). The agent lists every installed plugin with its parts (`agent.plugins()`) and tells each change through `agent.on` (`kind: "plugin"`). A listener that hears of a change finds it in the snapshot already. States and reasons are a fixed vocabulary (below); what to call them and what to show is the host's. A crew's workers tell theirs as `worker` events.
3. **The plugin says how its servers start; the host says the rest.** A manifest owns a server's launch: command, arguments, URL, which environment values it needs. The host's `PluginPolicy` owns whether the agent has the plugin, each server, each tool and each skill, what a call does (`effects`), when a person is asked (`ask`), whether tools are carried or found (`exposure`), and how long a call may take.
4. **Policies come in layers, and no layer widens another.** A host may give several (its own, a person's settings, a project's). Each field takes the strictest value among the layers that set it, whatever their order; a field none sets keeps what the plugin or the server says. A single layer may say a tool does less than its annotations (`effects`): that is a person's setting like any other, and the strictest of the layers that say anything wins.
5. **What the kit does not run is listed, not dropped.** Hooks, commands, agents, LSP servers, output styles, apps, monitors, themes, workflows, channels, `userConfig` and `bin/` are found by manifest key and by their usual files, and listed `unsupported`. Nothing of theirs runs.
6. **Agent Plugins is the layout; Claude's and Codex's are read as dialects.** `plugin.json` at the root, `skills/<name>/SKILL.md`, `mcp.json` at the root; `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json` and `.mcp.json` too. Names follow Agent Plugins (letters, digits, hyphens and dots); a dot becomes a hyphen in tool and skill names. Transports: `stdio` and streamable HTTP (`http`, `streamable-http`). The manifest's `skills`, `mcpServers` and `instructions` may point elsewhere (Claude's and Codex's), inside the plugin.
7. **Each server's tools are a set of their own.** Its exposure is the policy's, else `discover` when it has more than `kitDefaults.mcp.discoverAbove` tools (found through the catalog, not carried by every session). Its own instructions (`initialize`) join the plugin's, cut to `kitDefaults.mcp.instructionsChars`.
8. **A server runs only while it is needed.**
   - **Its tool list is kept** (names, descriptions, schemas, annotations, instructions) in the plugin's own storage, or a `cache` the host gives to share between agents. The key is a hash of how the server is started (command, arguments, environment and working directory, or URL and headers); no environment or header value is stored. A server that is known is `idle` at assembly, its tools there, and connects at its first call. One that is not is connected to at assembly, as the first run has to.
   - **The list is read at every connection**, and again when the server says it changed (`tools/list_changed`). The agent's tools, the part's count and what is kept follow. A new name that is taken is left out, and the part says which. A call that was judged by what was kept is not run when the tool turns out to do more than that: it fails, unsent, to be made again on the terms it has now.
   - **After a connect failed**, calls fail at once for `failFastMs`, with the last error and when it is tried again (`retryAt`). The host can have it tried now: `agent.reconnect({ plugin, id })`. A server that never started has no tools, so no call tries it again; `reconnect` does.
   - **With no call in flight for `idleMs`** it is closed (`idle`). A call is in flight from when the policies see it, so a person who takes long to answer `approve` does not lose the server under it. A call `approve` left `pending` is over: made again, or run on the answer, it starts the server again.
   - **Agents may share connections**, when the host gives them one pool (`pool: mcpPool()`). Those whose server is started the same way (the hash above, so with the same working directory), and that have the same credential store, have one connection, closed when the last of them closes or none has called it for the pool's `idleMs`. What a server remembers between calls is shared with it, which is why it is the host's choice. Tool policies, approvals, names and status are each agent's own. Without a pool every agent connects on its own.
9. **A failed call says whether it may have run** (`details.delivery`).
   - `not_sent`: it never went out (no connection, the connection was gone, the server's HTTP session was over). It is sent once more on a new connection.
   - `may_have_run`: it went out and no answer says what became of it (a timeout, a connection closed after the send, a 5xx). It is not sent again. Unless the tool is a read or `idempotent`, the failure is `retry: "never"` and says to check the effect first, and the turn's receipt is of a call that may have run, as after a restart.
   - `server_error`: the server answered with a protocol error, or refused the request over HTTP (4xx).
   - It is read off the transport (was the request handed over, did an answer to it come), not off the error: a server may answer with the codes the SDK gives a closed connection and a timeout.
10. **A person logs in; the kit only says that a login is needed.** Signing in widens what the agent may do.
   - **Tokens live in a store the host gives** (`credentials`, a `CredentialStore`: `get`, `put`, `delete` by the server's canonical URL), and nowhere else: not in the kit's kv, telemetry, the journal, receipts, events or a part's message. An error that says one back has it masked. One login serves every agent with that store. Whose it is (one per person, say) is the host's to decide; the store object is the identity.
   - **On the call path nothing logs in.** A connection sends the stored token and refreshes it. When the server answers 401 or 403 with a Bearer challenge, and there is no token it takes, its part is `needs_login` and calls fail, unsent, with `details.reason: "needs_login"` and `retry: "later"`. No browser is opened and no client registered. They fail at once for `failFastMs`, unless the store has another login by then.
   - **Only a server that a login can be made to needs one.** Without a token, the challenge has to lead to an authorization server's metadata (by the server's resource metadata, else at its own origin). A server that just answers 401 is `failed`. So is one with `auth: false` (in its spec or the policy), or with an `Authorization` header of its own.
   - **The host starts a login, because a person asked**: `agent.login({ plugin, id })` gives the `url` to open, `agent.completeLogin(state, callback)` takes the address the browser was sent back to, received or pasted, or the code alone. PKCE (S256); an attempt is good for `loginMs`, in the memory of the process that began it. The client is one the host or the spec gives, else it is registered then. Tools and plugins have no way to it: `PluginContext` has none, and an agent a plugin spawned refuses (`host_only`); the host logs in for a worker through the agent that spawned it (`{ agent }`).
   - **After it** a server whose tools are known is `idle` and the next call connects; one whose tools are not is connected to. A call under way is not cut off by a new login. `agent.logout` deletes the stored login for everyone with the store and closes their connections. It does not revoke the token at its provider: whoever has it can use it until it ends there.
   - **A refresh is one request**, however many calls and agents in the process wait for it, and the new tokens are written before anyone uses them. Only `invalid_grant` deletes a login, and only if the store still has the token that was refused. When no answer comes, or one that says nothing of the login (5xx, 429, no JSON), it is kept and the server is `failed` for now. A client the authorization server no longer knows needs a new login, and what is stored stays until then.
   - **Tokens are asked for this server alone** (RFC 8707). `resource` is what its metadata calls it, taken only when that is the server's URL or a parent of it on its origin; without metadata, its URL. A refresh goes to the authorization server that gave the login, wherever the MCP server points now.
   - **A server's headers and token go to its own origin only.** A redirect elsewhere is not followed, not even from http to https on the same host: give the https URL. The authorization server does not get the configured headers. There is no fallback to the older HTTP+SSE transport.
   - **A pooled connection is of one store** (decision 8): agents with different stores, or none, never share one.
   - **A call that needs more scopes than were granted** is `needs_login` too, while the other tools go on. The next login asks for those on top, unless the host names the `scopes`.
11. **What a plugin runs, a person approves.** A stdio server is a command on this machine. A host that loads directories it does not control should give a `trust` store; with it, a server nobody approved is never started. Without it every server is started.
   - **The subject is exactly what would run** (`TrustSubject`): the program as it is found (`PATH`), arguments, working directory, the names of what is set in its environment and a hash of each value, and the content of every file in the plugin's directory that the command or its arguments name (`server.js`, `--import=…`, a path in a shell's script). A directory they name counts with all that is in it. One hash covers all of it. No environment value is shown or stored; arguments are shown as they would be run, so a secret belongs in `env`.
   - **It is read again at every start**, not only at load: an edited spec or file needs approving again the next time the server is started or connected to. What is running goes on. The program is started by the path that was looked at.
   - **What is not approved is skipped and listed**, not queued: the part is `needs_approval` (`untrusted`), it has no tools, also none that were kept from before, and nothing waits for it. If its files changed since it was last started, the call that would start it fails unsent, with `details.reason: "needs_approval"`.
   - **Only a person approves, through the host**: `agent.trustSubject({ plugin, id })` is what to show, `agent.trust({ plugin, id }, { hash, by })` approves what was shown and fails (`changed`) when that is not what is there any more. `agent.untrust` revokes what runs and what would run now, and stops it. Both hold for everyone with the store. Tools and plugins have no way to it, as with logins (`host_only`).
   - **A pooled connection is of one approved hash** (decision 8), never of an earlier one, nor shared with a host that asks for no approval.
   - **What it does not cover**: what the named files load in turn (`import`, `node_modules`), files outside the plugin's directory (the program itself, what is in `${PLUGIN_DATA}`) or named only in the environment, and what a command fetches (`npx`). A plugin that ships one bundled file, or names its directory, is covered whole. A file changed between the look and the start is not noticed until the next one. A store or file that cannot be read is no approval: the server is `failed`.
   - Servers over HTTP run nothing here; code plugins, and servers handed to the runtime (`mcp`), are the host's own.
12. **Marketplaces, installing and updating are the host's.** The kit reads a directory that is there. Where it came from and at which revision is not its business; whether a person lets it run is (decision 11).
13. **A skill says on what terms it is used, and none of them grants anything.** What a skill's frontmatter says is read into `SkillMeta` (`SkillTerms`), for a plugin's skills and the host's alike.
   - **Who may use it** (`invocation`: `model`, `user` or `both`). Each of `disable-model-invocation`, `user-invocable` and `policy.allow_implicit_invocation` (in `agents/openai.yaml`) can take one side away, and none gives it back. A skill that leaves nobody is not one (`skill_invalid`). One that is only for people is not in the model's catalog, and `skill_read` refuses it (`denied`) unless a person asked for it in this turn.
   - **A person asks through the record, not a tool.** The host puts `data.skill: { name, args? }` on the entry the person writes; how they typed it is the host's. The turn that is given the entry gets the skill's text with it: at its start, steered in, or with the page `inbox_read` gives. It is sent once and in full, outside the turn's context budget, as the message itself is (`Block.whole`, `context.md`). What cannot be given is said, with why.
   - **Only a person's entry counts**, in code: the author has to be a person, and so has whoever last edited it (`ViewEntry.editedBy`), since any member can write an edit. What was retracted or wiped asks for nothing.
   - **Arguments**: `$ARGUMENTS` is all of them, `$0` and `$ARGUMENTS[0]` the first word, `$name` the one the skill declares (`arguments`). A text with no place for them has them after it. `args` is a line, or an object by the declared names. Nothing in the text is run.
   - **`paths`**: such a skill is in the catalog once the conversation's trace has a file they match (`Trace.paths`: what calls that did not fail named as `path` or `file_path`). It reaches the session as drift, like an edited skill. This decides what is told, not what may be read: `skill_read` gives it by name before that.
   - **The catalog's budget** is a share of the window, at most 16,000 characters (`kitDefaults.skillsCatalog`).
   - **`allowed-tools` only narrows.** In a turn a person asked for the skill, and in those that follow it up, the kit's tools outside the list are denied. (A request the agent came upon by itself, with `inbox_read`, holds that turn alone.) With several such skills, a tool has to be on the list of one of them. The tools for the inbox (every set on `inboxScope`), `skill_read` and the context's are never taken away, so the agent can read what it was given and answer. Names are the kit's, `*` stands for anything, and what follows in brackets (`Bash(git *)`) is not looked at; `mcp__<server>__<tool>` of the plugin's own servers is read as the kit's name for it. The runtime's own tools are not the kit's to deny, and a skill the model reads by itself holds it to nothing.
   - **Where a runtime finds skills itself**, `writeSkills` keeps the frontmatter as written, so the runtime reads its own keys, but for `allowed-tools` and `hooks`: there the one approves tools beforehand and the other runs commands, and both are a person's to allow. A skill only for people is marked so in every form there is, because a runtime reads only its own. `paths` works there as far as the runtime knows the key.
   - `agent.skills()` lists them all, with who gave each, for a host to offer.
14. **What a server asks during a call, a person answers.** MCP's elicitation, form mode.
   - **It goes to `approve`** as a runtime's question does (`kind: "question"`): its fields are the `questions`, and `form` has the server's name, its message, the schema as it was given and the call it belongs to. `answer` sends it, `{ declined: true }` or `deny` declines. An answer that does not fit the schema is refused by field (`FormError`), and the form stays open.
   - **Nothing accepts a form but an answer.** With no `approve`, one that fails, or one that says `allow` without an answer, it is declined. No default of the server's is filled in: a field left empty is not sent.
   - **The time**: all the forms of one call together get `kitDefaults.mcp.formWaitMs` (5 min; `formWaitMs`), one shown at a time; then they are declined. So a server cannot hold a call, or a person, for longer. `approvals.waitMs` is another matter (how long a held call waits before it fails `held`), and is 0 unless set. While a form is open the call's own time stands still, and so does that of a catalog call around it (`ToolContext.pause`). A runtime with a limit of its own on tool calls may still give up sooner; the form ends with the call.
   - **Whose it is.** The protocol does not say which call a form belongs to. With one of the agent's calls under way, that one; with several, the form names none and the time of all stands still. Over a shared connection (decision 8) with calls of two agents under way, it is declined, since it might be shown to the wrong person. So is one that comes outside a call.
   - **What was entered goes to the server and nowhere else.** Events and telemetry have the fields' names and what came of the form, never an answer. Values of secret fields (`format: "password"`, `writeOnly`, `sensitive`, `secret`, or such a name) and token-shaped ones are also masked in whatever the server says after, from six characters on: results, errors, stderr.
   - **`inboxApprove`** asks one field at a time, and again for what does not fit. A form with a secret field it declines: a reply stays in the record. A host that wants those shows them itself (`secret` on the question).
   - **URL mode is declined.** The kit opens no page a server names, and offers none to a person.
15. **A server's resources are read by reference.**
   - `mcp:<plugin>/<server>` lists them, `mcp:<plugin>/<server>/<uri>` is one: a context `Resolver` (`context.md`), so `context_resolve` reads them page by page within its budget. The plugin's name is the kind, `-` as `_` (a name a kind cannot hold gets a hash). The URI is written with `_` and two hex digits for what an id cannot have, since the grammar has no `%`. A resource link in a tool's result comes with its reference, and the agent's instructions say where each server's list is.
   - **The lists** (resources, templates, prompts; `listMax` of each) are read at every connection and when the server says they changed, and kept with its tools (decision 8). A server that is not approved has none (decision 11). Reading a resource connects as a call does.
   - **A resource is read when its first page is asked for**, and the other pages are of what was read then. So nothing is kept that an update would make wrong, and the kit does not subscribe to any (`resources/updated`).
   - Text is given as text, anything else as one line (what it is, how long).
   - **Reading asks nobody.** `resources: false` in the policy takes them away, and so does `ask: "always"`, which is of everything a server is asked.
16. **A server's prompts are skills a person asks for** (decision 13), named as its tools are, and only for people. Their text comes from the server when a person asks, with the arguments they gave: an object by name, or a line, whose last argument has the rest of the words. One that is missing and required is said, and the turn goes on. They are neither in the model's catalog nor written for the runtime (`SkillSource.live`). A name another skill has stays that one's. In a policy's `skills` one is `<server>-<prompt>`.

## States

| State | What it means |
| --- | --- |
| `starting` | being started (a server connecting) |
| `ready` | in use; a server says how many of its tools the agent has (`tools`), how many resources it can read (`resources`) and how many prompts people can ask for (`prompts`) |
| `idle` | known, not running: a server not needed yet, or closed for want of calls; the next call starts it |
| `disconnected` | was ready, went away; the next call connects again |
| `failed` | could not be started or read. A server whose tools are known keeps them, and calls fail at once until `retryAt`; one that is not has none |
| `off` | the host's policy turned it off |
| `needs_login` | the server wants a login and there is none it takes, or a call needs more than it allows; a person logs in through the host (`loginable`: `agent.login`) |
| `needs_approval` | no person approved what the server would run, as it is now; it is not started and has no tools (`trustable`: `agent.trust`) |
| `needs_setup` | something the host has to give is missing (`missing`: the names) |
| `unsupported` | the plugin has it; the kit does not run it |

Reasons: `manifest_unreadable`, `name_invalid`, `path_outside`, `spec_invalid`, `transport_unsupported`, `missing_env`, `connect_failed`, `name_clash` (another server has a tool of that name; on a part that is not `failed`, only the tools in `message` are left out), `skill_invalid`, `untrusted`, `policy`, `unsupported`. Messages are masked of token-shaped strings.

Part ids: `server:<name>`, `skill:<name>` (the plugin's own name for it), `instructions`, `mcp` (the servers file), `skills:<path>`, `manifest` (a folder that is not a plugin), and the component's kind for what is unsupported. A part's `since` is when it last changed. `reconnectable`: the host can have it connected to now (`agent.reconnect`; for a worker's part, with `{ agent }`). `loginable`: a person can log in to it (`agent.login`), whether or not someone has. `trustable`: what it runs needs a person's approval, given or not (`agent.trustSubject`). `fetchable`: a server over HTTP the host can send its own requests to, with its headers and login (`agent.serverFetch`).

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
| `auth: false` | no login, if any says so |
| `resources: false` | not to be read, if any says so |

`effects` and `timeoutMs` as options of `loadPlugin` and `mcpPlugin` are one more layer.

## Not yet

**Hooks** stay out until there is a way to run them that keeps "constraints in code": as tool and turn policies, under the same trust as any command a plugin runs (decision 11).
