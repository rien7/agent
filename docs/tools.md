# agent-tools

`@rien7/agent/tools`: tools an agent calls, independent of the runtime and the transport. A definition carries its schema, effect and limits. `invoke` is the one call path, and binding to a runtime (oar's `serveMcpTools`, and `mcpBridge` in `@rien7/agent/oar` for a runtime that takes no credentialed entry) only adapts that path.

## Decisions

1. **The schema is the contract, and it is checked.** Every call is validated before `run`. Unknown fields are rejected, nothing is coerced, and every issue has a path (`a.b[0]`), so the model can fix its input. Runtimes do not validate MCP calls, so this package does. A tool of an MCP server the kit serves is checked against that server's schema, which decides about unknown fields (`plugins.md`, decision 7).
2. **Zero-dependency builder, any Standard Schema.** `s.string/number/integer/boolean/enum/array/object/unknown` with `.optional()`, `.nullable()`, `.describe()` and `.secret()`. `fromStandard(schema)` adapts zod 4, valibot or any other library that implements Standard Schema plus Standard JSON Schema. With zod, use `z.strictObject`; `z.object` drops unknown fields and its JSON omits `additionalProperties: false`.
3. **Errors have codes, not prose.** A result is `{ ok: true, value, text?, parts? }` or `{ ok: false, error: { code, message, retry, issues?, details? } }`. The codes are `invalid_input`, `not_found`, `denied`, `held`, `conflict`, `unavailable`, `timeout`, `cancelled`, `too_large` and `internal`. `retry` (`fix_input`, `later` or `never`) tells the model what to do next and defaults from the code. A domain's own reason goes in `details.reason`. `run` may return `fail(...)` or throw `ToolFailure`; any other exception becomes `internal`. `parts` carries images (`{ kind: "image", data, mediaType }`, base64) beside the text; they do not count against `maxChars`.
4. **Effects, not permissions.** A tool declares its effect (`read`, `write` or `destructive`), plus `idempotent`, `external` and `callKey` (what makes two calls the same piece of work; `false`: every call is new work). The host passes a call's key in `ctx.call.key`, the same when the call is done again: a tool that calls a system taking idempotency keys passes it on. Policies decide from these facts, and so do the oar annotations (`readOnlyHint`, `destructiveHint` and the rest). The package hard-codes no tool names.
   - `leeway` says whether a call narrows or widens what the agent may do afterwards: `"narrows"`, `"widens"`, or a function of the checked input (`(input) => input.to === "running" ? "widens" : "narrows"`), which may be async when it has to read the present value (is this budget a raise?). Absent or undefined: neither. It is a fact like the others; `holdWidening` acts on it.
5. **Scope is the binding's job.** `Tool<S>` receives `ctx.scope` of type `S`, for example memory's `{ attribution }` or context's `{ conversation }`. A binding supplies the scope in one of two ways:
   - a fixed value for the session;
   - a resolver called on every call.

   A resolver that returns `null` means no turn is running, and the call is denied. Identity never comes from the model's input.
   - A tool with an input that says what the call is for gives the call's own scope: `scopeFor(input, scope)`, after the input is checked and before any policy. The policies, the ask, the handler, `observe` and the calls it makes have that one; a `ToolFailure` it throws is the call's error. `withField(input, field)` adds such a field to an object schema, which itself never sees it.
6. **Budgets are part of the definition.** Each tool has two limits:
   - `maxChars` on the text the model reads, default 24 000. A longer result does not fail: the model reads its start and a line on the rest. With `spill` the host keeps the whole text where the agent can read it (a file, say) and the line says where; without it, or when the host keeps nothing, the line says the rest is not kept and to ask for less. A call made inside another (`ctx.invoke`) is not cut: its result goes to the outer call, which is.
   - `timeoutMs`, default 45 s, under the shortest common MCP client timeout.

   Cancellation follows the call's `signal`. A call that waits for something that is not its own time (a person who fills in a form) stops its clock with `ctx.pause()`, and that of the call it was made in; what it returns starts them again.
7. **Policies wrap calls.** A policy has an optional `before(call)` that returns allow, deny or hold, and an optional `after(call, result)`.
   - A hold goes to the binding's `ask`, which answers allow, deny or pending; pending is the `held` error.
   - The library includes `denyNames`, `onlyEffects`, `holdWhen` and `holdWidening({ reason?, apply? })`, which holds every call whose tool says it widens, each time (`everyTime`). A `leeway` that throws fails the call.
   - A hold may limit what a lasting grant is for: `onlyFor`, an id of what the policy knows the call to be for (`holdWhen({ onlyFor: (scope) => scope.mount })`). Null, `""`, undefined or nothing: ask every time, also in a hold a policy writes itself, since a scope that has no such id must not give a grant for the whole tool. A policy that copies another's hold leaves the key out where it is not there (`...hold`, not `onlyFor: hold.onlyFor`). `ask` gets it; keeping grants is the host's.
   - A hold may ask to be run on the answer (`apply: "on_answer"`): the host then runs the allowed call itself instead of having the agent call again, where it can. `ask` gets it, with `raw`, the input as given. This package only passes it on; the kit does it (`kit.md`, "Run on the answer").
   - Each hold is asked. From the second on, `further` says that another hold on this very call was just allowed.
   - Dispatcher tools (`dispatches: true`, such as `tool_call`) skip `before`. The inner call goes through the policies itself, with `call.parent` set.
8. **Events with secrets masked.** `onEvent` receives `started` and `ended`. `ended` carries the outcome, summary, chars, `maxChars` and ms, `cut` when the result was longer (its length, and where it was kept), plus a failure's `retry`, the `issues` paths (no values), the `policy` that denied or held the call, and `asked` (what the ask answered). Fields marked `.secret()` and token-shaped strings are masked as `•••`.
   - A tool's own facts come with `ended` as `facts`. `observe(input, result, scope)` returns ids, keys, counts and versions about the finished call, never the content. `input` is masked; a throw gives none. The catalog tools give theirs (`hits`, `names`, `found`). See `telemetry.md`.
9. **Discovery for big tool sets.** `toolCatalog({ always, discover })` exposes the `always` tools plus meta tools:
   - `tools_search` returns lexical hits; it scores CJK by character, and you can swap in your own ranker with `rank`;
   - `tool_describe` returns up to 3 schemas within a 24 000-character budget, and never truncates a schema;
   - `tool_call` dispatches through `ctx.invoke`.

   The model sees a few schemas instead of every one of them.

   With `domains` (`{ name, about?, instructions?, tools }`: tools that belong together) there is a fourth, `domain_open`. It returns all the tools of one with their schemas, and the domain's `instructions` (how to use them), which are nowhere before that. Within `domainBudget` (20 000 characters) the instructions take at most half (cut beyond it), every tool has at least its name and first sentence, and a schema that does not fit is left out, never cut: `tool_describe` has it. `catalog.domains()` lists them (name, the first sentence of `about`, else of `instructions`, number of tools) for the host to put where the model always sees it. A domain groups what is shown and nothing else: tools are called with `tool_call`, and policies, holds and grants are each tool's own.
10. **A testkit every tool passes.** `toolContract` checks the definition (name, description length, an object schema with `additionalProperties: false`). It also checks that valid inputs neither fail with `internal` nor exceed `maxChars`, that invalid inputs fail with `invalid_input` and issues, and that an aborted signal gives `cancelled`.

## Binding to oar

`@rien7/agent/oar` (the oar adapter, its own package; agent-tools does not depend on oar):

- `hostTool(tool, call)` is the transport alone: the tool's name, description, schema and annotations, with `call(input, { signal })` running it and `hostResult` mapping the outcome (text, image parts as MCP image content, failures as `isError`). It binds nothing; a host that binds calls itself (the kit) uses this.
- `toHostTools(tools, { scope, policies?, ask?, onEvent? })` is the plain binding on top of it, returning oar `HostTool`s.
- `serveTools({ name, tools, serve: serveMcpTools, ... })` returns `{ server, setTools, close }`.

Errors reach the model as `isError` content: `{"error":{code,message,retry,...}}`.

## The boundary with the kit

This package is about **one tool and one call**: what a tool is, and how a call runs (validate, policies, ask, run under a timeout, measure, events). It has no turn, agent, inbox, plugin or runtime session; the scope is a type parameter the caller supplies. `renamed(tool, name)` is the only helper over a tool's identity.

`@rien7/agent/kit` decides **which tools an agent has in a turn, under which rules, and how they reach the runtime**: it collects the sets, derives each scope from the turn, composes the policies and approval, picks what is discoverable, checks names, and hands adapters bound calls. It runs nothing itself: every call is `invoke`.

Tools a runtime has on its own (its shell, its file tools) and MCP servers handed to the runtime (`mcp`) are not `Tool`s and never pass through `invoke`, so these policies do not cover them; the kit only declares them, and the runtime's own permission requests cover them. The MCP servers of plugins are served by the kit itself, as `Tool`s, so these policies do cover theirs (`kit.md`, "External plugins").

## Users in this repo

- `@rien7/agent/memory` `memoryTools` and `stageTools`, with scope `{ attribution }`.
- `@rien7/agent/context` `engine.tools` (`context_resolve`, `context_search`, `context_read`), with scope `{ conversation }`.
