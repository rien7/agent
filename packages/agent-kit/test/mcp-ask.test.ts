import { afterEach, describe, expect, test } from "bun:test";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  ElicitResultSchema,
  ErrorCode,
  ListRootsResultSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { createInbox, createMemoryStore } from "@rien7/agent-inbox";
import { createTelemetry, jsonlSink, kvBlobs } from "@rien7/agent-telemetry";
import { invoke } from "@rien7/agent-tools";
import { asksIn } from "../src/asks.ts";
import { connectMcp, type McpEvent, mcpPool } from "../src/external.ts";
import {
  type ApprovalRequest,
  type Approve,
  FormError,
  inboxApprove,
  type McpServerSpec,
  memoryKv,
  type QuestionAnswer,
} from "../src/index.ts";
import { formAsker } from "../src/mcp-ask.ts";
import { fillForm, formFields, formQuestions } from "../src/mcp-form.ts";
import {
  agentWith,
  closeAll,
  closing,
  form,
  server,
  until,
} from "./with-servers.ts";

afterEach(closeAll);

type FormRequest = Extract<ApprovalRequest, { kind: "question" }>;

/** An `approve` that hands each form to the test. */
function person(on: (r: FormRequest) => void | Promise<void> = () => {}) {
  const asked: FormRequest[] = [];
  const approve: Approve = async (r) => {
    if (r.kind !== "question") return "allow";
    asked.push(r);
    await on(r);
    return "pending";
  };
  return { asked, approve };
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const NAME = form({ name: { type: "string" } }, ["name"]);

/** The server itself, its calls made as the kit's path does. */
async function connect(
  spec: McpServerSpec,
  o: Parameters<typeof connectMcp>[1] = {},
) {
  const events: McpEvent[] = [];
  const mcp = await connectMcp(spec, { ...o, onEvent: (e) => events.push(e) });
  closing(() => mcp.close());
  const ask = async (
    requests: unknown[],
    more: Record<string, unknown> = {},
    signal?: AbortSignal,
  ) => {
    const tool = mcp.tools.find((t) => t.name === "ask");
    if (!tool) throw new Error("no ask");
    const { result, text } = await invoke(
      tool,
      { requests, ...more },
      {
        scope: { agent: "a", conversation: "c", turn: "t" },
        callId: "call-1",
        ...(signal ? { signal } : {}),
      },
    );
    return { result, text, got: result.ok ? JSON.parse(text) : null };
  };
  return { mcp, ask, events };
}
const formEvents = (events: McpEvent[]) =>
  events.filter((e) => e.kind.startsWith("form_"));

describe("a form", () => {
  const fields = (properties: Record<string, unknown>, required?: string[]) =>
    formFields({
      type: "object",
      properties,
      ...(required ? { required } : {}),
    });
  const fill = (
    properties: Record<string, unknown>,
    answers: Extract<QuestionAnswer, { answers: unknown }>["answers"],
    required?: string[],
  ) => fillForm(fields(properties, required) ?? [], answers);

  test("is flat: strings, numbers, booleans and choices, as questions", () => {
    const all = fields(
      {
        name: { type: "string", title: "Name", description: "In full" },
        n: { type: "integer", minimum: 1 },
        ok: { type: "boolean" },
        size: {
          type: "string",
          enum: ["s", "l"],
          enumNames: ["Small", "Large"],
        },
        tone: {
          type: "string",
          oneOf: [
            { const: "a", title: "Same" },
            { const: "b", title: "same" },
          ],
        },
        tags: { type: "array", items: { type: "string", enum: ["x", "y"] } },
      },
      ["name"],
    );
    expect(formQuestions(all ?? [])).toEqual([
      {
        id: "name",
        question: "Name: In full",
        multiSelect: false,
        allowOther: true,
        secret: false,
      },
      {
        id: "n",
        question: "n",
        multiSelect: false,
        allowOther: true,
        secret: false,
        optional: true,
      },
      {
        id: "ok",
        question: "ok",
        options: [{ label: "true" }, { label: "false" }],
        multiSelect: false,
        allowOther: false,
        secret: false,
        optional: true,
      },
      {
        id: "size",
        question: "size",
        options: [
          { label: "Small", description: "s" },
          { label: "Large", description: "l" },
        ],
        multiSelect: false,
        allowOther: false,
        secret: false,
        optional: true,
      },
      {
        id: "tone",
        question: "tone",
        // Two that read the same are told apart by their values.
        options: [{ label: "a" }, { label: "b" }],
        multiSelect: false,
        allowOther: false,
        secret: false,
        optional: true,
      },
      {
        id: "tags",
        question: "tags",
        options: [{ label: "x" }, { label: "y" }],
        multiSelect: true,
        allowOther: false,
        secret: false,
        optional: true,
      },
    ]);
    for (const deep of [
      { type: "object", properties: {} },
      { type: "array", items: { type: "object" } },
      { type: "array", items: { type: "string" } },
      { type: "string", enum: [1] },
      { type: "null" },
      "string",
    ])
      expect(fields({ deep })).toBeNull();
    expect(formFields({ type: "object" })).toBeNull();
    expect(formFields(undefined)).toBeNull();
    expect(
      fields(
        Object.fromEntries(
          Array.from({ length: 51 }, (_, i) => [`f${i}`, { type: "string" }]),
        ),
      ),
    ).toBeNull();
  });

  test("a field is secret when the server marks it, or by its name", () => {
    const secret = (name: string, s: object = {}) =>
      fields({ [name]: { type: "string", ...s } })?.[0]?.secret;
    expect(secret("x")).toBe(false);
    for (const mark of [
      { format: "password" },
      { writeOnly: true },
      { sensitive: true },
      { secret: true },
      { "x-sensitive": true },
      { "x-secret": true },
      { title: "Your API key" },
    ])
      expect(secret("x", mark)).toBe(true);
    for (const name of ["password", "apiKey", "access_token", "clientSecret"])
      expect(secret(name)).toBe(true);
    expect(
      fields({ n: { type: "number", sensitive: true } })?.[0]?.secret,
    ).toBe(true);
    // Of a number, a name says little.
    expect(fields({ max_tokens: { type: "number" } })?.[0]?.secret).toBe(false);
  });

  test("answers become the types the schema has", () => {
    expect(
      fill(
        {
          s: { type: "string" },
          n: { type: "number" },
          i: { type: "integer" },
          b: { type: "boolean" },
          one: { type: "string", enum: ["s"], enumNames: ["Small"] },
          many: {
            type: "array",
            items: {
              anyOf: [
                { const: "x", title: "X, or so" },
                { const: "y", title: "Y" },
              ],
            },
          },
          line: { type: "array", items: { type: "string", enum: ["a", "b"] } },
        },
        {
          s: { text: " as typed " },
          n: { text: "1.5" },
          i: { text: " 7 " },
          b: { selected: ["false"] },
          one: { selected: ["Small"] },
          many: { selected: ["X, or so", "y"] },
          line: { text: "a, B,a" },
        },
      ),
    ).toEqual({
      content: {
        s: " as typed ",
        n: 1.5,
        i: 7,
        b: false,
        one: "s",
        many: ["x", "y"],
        line: ["a", "b"],
      },
    });
  });

  test("what does not fit is said by field; what is left empty is left out, a default too", () => {
    const wrong = (schema: object, text: string) => {
      const r = fill({ f: schema }, { f: { text } });
      return "issues" in r ? r.issues[0]?.message : r.content.f;
    };
    expect(wrong({ type: "string", minLength: 3 }, "ab")).toBe(
      "at least 3 characters",
    );
    expect(wrong({ type: "string", maxLength: 1 }, "ab")).toBe(
      "at most 1 characters",
    );
    expect(wrong({ type: "string", format: "email" }, "ab")).toBe(
      "not a valid email",
    );
    expect(wrong({ type: "string", format: "email" }, "a@b.c")).toBe("a@b.c");
    expect(wrong({ type: "string", format: "uri" }, "a b")).toBe(
      "not a valid uri",
    );
    expect(wrong({ type: "string", format: "date" }, "2026-02-30")).toBe(
      "not a valid date",
    );
    expect(wrong({ type: "string", format: "date" }, "2026-02-28")).toBe(
      "2026-02-28",
    );
    expect(wrong({ type: "string", format: "date-time" }, "2026-02-28")).toBe(
      "not a valid date-time",
    );
    // One the kit does not know is the server's to check.
    expect(wrong({ type: "string", format: "other" }, "x")).toBe("x");
    expect(wrong({ type: "number" }, "x")).toBe("a number");
    expect(wrong({ type: "integer" }, "1.5")).toBe("a whole number");
    expect(wrong({ type: "integer", maximum: 3 }, "4")).toBe("at most 3");
    expect(wrong({ type: "boolean" }, "maybe")).toBe("true or false");
    expect(wrong({ type: "string", enum: ["a", "b"] }, "c")).toBe(
      "one of a, b",
    );
    expect(
      wrong(
        {
          type: "array",
          minItems: 2,
          items: { type: "string", enum: ["a", "b"] },
        },
        "a",
      ),
    ).toBe("at least 2 of them");
    expect(
      fill(
        { a: { type: "string", default: "x" }, b: { type: "string" } },
        { a: { text: " " } },
        ["b"],
      ),
    ).toEqual({ issues: [{ field: "b", message: "required" }] });
    expect(
      fill({ a: { type: "string", default: "x" } }, { a: { text: "" } }),
    ).toEqual({ content: {} });
    // A name from every object's prototype is a field like any other.
    expect(
      fill({ constructor: { type: "string" } }, {}, ["constructor"]),
    ).toEqual({ issues: [{ field: "constructor", message: "required" }] });
  });
});

describe("a server that asks during a call", () => {
  test("a person fills the form in: `approve` has it whole, the server gets the answers", async () => {
    const { asked, approve } = person((r) =>
      r.answer({ answers: { name: { text: "Ada" }, n: { text: "3" } } }),
    );
    const { agent } = await agentWith([server().spec], {}, { approve });
    const seen: string[] = [];
    agent.on((e) => {
      if (e.kind === "tool") seen.push(e.state);
    });
    const ask = form(
      { name: { type: "string" }, n: { type: "integer" } },
      ["name"],
      "Who is it for?",
    );
    const out = await agent.call("fx-ask", { requests: [ask] });
    expect(JSON.parse(out.text)).toEqual([
      { action: "accept", content: { name: "Ada", n: 3 } },
    ]);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      kind: "question",
      type: "elicitation",
      agent: "a",
      turn: { stream: "chat" },
      questions: [{ id: "name" }, { id: "n", optional: true }],
      form: {
        server: "fx",
        message: "Who is it for?",
        schema: ask.requestedSchema,
        call: { tool: "fx-ask" },
      },
    });
    // Over: whoever shows it takes it away.
    expect(asked[0]?.signal.aborted).toBe(true);
    // And the call was seen waiting for a person.
    expect(seen).toEqual(["started", "asked", "answered", "ended"]);
  });

  test("declined by the person, by `deny`, and by an `approve` that only says yes or fails", async () => {
    const answers: Record<string, Approve> = {
      person: person((r) => r.answer({ declined: true })).approve,
      deny: async () => "deny",
      allow: async () => "allow",
      throws: async () => {
        throw new Error("no");
      },
    };
    await Promise.all(
      Object.entries(answers).map(async ([how, approve]) => {
        const { ask, events } = await connect(server().spec, { approve });
        expect((await ask([NAME])).got).toEqual([{ action: "decline" }]);
        const said = how === "allow" || how === "throws";
        expect(formEvents(events).at(-1)).toMatchObject({
          kind: "form_answered",
          action: "decline",
          ...(said ? { reason: "nobody" } : {}),
        });
        if (!said)
          expect(formEvents(events).at(-1)).not.toHaveProperty("reason");
      }),
    );
  });

  test("an answer that does not fit is refused, and the form stays open", async () => {
    let issues: unknown;
    const { approve, asked } = person(async (r) => {
      await r.answer({ answers: { name: { text: "" } } }).catch((e) => {
        issues = e instanceof FormError && e.issues;
      });
      await r.answer({ answers: { name: { text: "Ada" } } });
      // Too late to change.
      await r.answer({ declined: true });
    });
    const { ask } = await connect(server().spec, { approve });
    expect((await ask([NAME])).got).toEqual([
      { action: "accept", content: { name: "Ada" } },
    ]);
    expect(issues).toEqual([{ field: "name", message: "required" }]);
    expect(asked).toHaveLength(1);
  });

  test("nobody to ask, or no time for it: declined at once", async () => {
    const { approve, asked } = person();
    const [none, noTime] = await Promise.all([
      connect(server().spec),
      connect(server().spec, { approve, formWaitMs: 0 }),
    ]);
    expect((await none.ask([NAME])).got).toEqual([{ action: "decline" }]);
    expect((await noTime.ask([NAME])).got).toEqual([{ action: "decline" }]);
    expect(asked).toEqual([]);
    expect(formEvents(none.events)).toMatchObject([{ reason: "nobody" }]);
  });

  test("no answer in time: declined, and nobody can answer any more. All of a call's forms have that time together", async () => {
    const { approve, asked } = person();
    const { ask, events } = await connect(server().spec, {
      approve,
      formWaitMs: 80,
    });
    const began = Date.now();
    const out = await ask([NAME, NAME, NAME]);
    expect(out.got).toEqual(Array(3).fill({ action: "decline" }));
    expect(Date.now() - began).toBeLessThan(1_000);
    // The later ones were not shown.
    expect(asked).toHaveLength(1);
    expect(asked[0]?.signal.aborted).toBe(true);
    await asked[0]?.answer({ answers: { name: { text: "late" } } });
    expect(
      formEvents(events).filter((e) => e.kind === "form_answered"),
    ).toEqual(Array(3).fill(expect.objectContaining({ reason: "unanswered" })));
  });

  test("the call's time stands still while a form is open, and goes on after it", async () => {
    // Longer than the call may take (and the grace the call path adds).
    const { approve } = person((r) => {
      setTimeout(
        () => void r.answer({ answers: { name: { text: "x" } } }),
        1_500,
      );
    });
    const [slow, hung] = await Promise.all([
      connect(server().spec, { approve, timeoutMs: 300 }),
      connect(server().spec, { approve, timeoutMs: 300 }),
    ]);
    const [fine, late] = await Promise.all([
      slow.ask([NAME]),
      hung.ask([NAME], { waitMs: 3_000 }),
    ]);
    expect(fine.got).toEqual([{ action: "accept", content: { name: "x" } }]);
    expect(late.result).toMatchObject({
      ok: false,
      error: { code: "timeout", details: { delivery: "may_have_run" } },
    });
  });

  test("one form is shown at a time", async () => {
    let open = 0;
    let most = 0;
    const { approve, asked } = person((r) => {
      most = Math.max(most, ++open);
      setTimeout(() => {
        open--;
        void r.answer({ answers: { name: { text: r.form?.message ?? "" } } });
      }, 20);
    });
    const { ask } = await connect(server().spec, { approve });
    const each = ["1", "2", "3"].map((m) =>
      form({ name: { type: "string" } }, [], m),
    );
    expect((await ask(each, { at: "once" })).got).toEqual(
      ["1", "2", "3"].map((name) => ({ action: "accept", content: { name } })),
    );
    expect(asked).toHaveLength(3);
    expect(most).toBe(1);
  });

  test("a call that is cancelled takes its form with it", async () => {
    const { approve, asked } = person();
    const { ask } = await connect(server().spec, { approve });
    const stop = new AbortController();
    const out = ask([NAME], {}, stop.signal);
    await until(() => asked.length === 1, "the form");
    stop.abort();
    expect((await out).result).toMatchObject({
      ok: false,
      error: { code: "cancelled" },
    });
    await until(() => asked[0]?.signal.aborted === true, "its end");
  });

  test("URL mode is declined, and nobody is asked; what is not a flat form is an error", async () => {
    const { approve, asked } = person();
    const { ask, events } = await connect(server().spec, { approve });
    const { got } = await ask([
      {
        mode: "url",
        message: "Open this",
        url: "https://example.com/",
        elicitationId: "1",
      },
      form({ deep: { type: "object", properties: {} } }),
      { requestedSchema: NAME.requestedSchema },
    ]);
    expect(got[0]).toEqual({ action: "decline" });
    expect(got[1].error).toContain("a flat form");
    expect(got[2].error).toContain("a message");
    expect(asked).toEqual([]);
    expect(formEvents(events)).toMatchObject([{ reason: "url" }]);
  });

  test("with several calls under way the form names none, and the time of all stands still", async () => {
    const { approve, asked } = person((r) => {
      setTimeout(
        () => void r.answer({ answers: { name: { text: "x" } } }),
        1_500,
      );
    });
    const { ask } = await connect(server().spec, { approve, timeoutMs: 400 });
    // Longer than it may take, but for the time the form is open.
    const [idle, asking] = await Promise.all([
      ask([], { waitMs: 1_750 }),
      pause(100).then(() => ask([NAME])),
    ]);
    expect(idle.got).toEqual([]);
    expect(asking.got).toMatchObject([{ action: "accept" }]);
    expect(asked[0]?.form).not.toHaveProperty("call");
    // Those are over: the next one is of the call that asks.
    await ask([NAME]);
    expect(asked[1]?.form?.call).toEqual({ id: "call-1", tool: "ask" });
  });

  test("outside a call nobody is asked", async () => {
    const { approve, asked } = person();
    const s = server();
    const { ask } = await connect(s.spec, { approve });
    await ask([NAME], { at: "after" });
    await until(() => s.reads().length === 1, "its answer");
    expect(s.reads()).toEqual(['{"action":"decline"}']);
    const told: unknown[] = [];
    const alone = formAsker({
      server: "s",
      approve,
      waitMs: 1_000,
      tell: (e) => told.push(e),
      secret: () => undefined,
    });
    expect(await alone.ask(NAME, new AbortController().signal)).toEqual({
      action: "decline",
    });
    expect(told).toMatchObject([{ reason: "no_call" }]);
    expect(asked).toEqual([]);
  });

  test("over a shared connection a form goes to whoever's call it is; with calls of two, to neither", async () => {
    const pool = mcpPool();
    const { spec } = server();
    const one = person((r) => r.answer({ answers: { name: { text: "one" } } }));
    const two = person((r) => r.answer({ answers: { name: { text: "two" } } }));
    const a = await connect(spec, { pool, approve: one.approve });
    const b = await connect(spec, { pool, approve: two.approve });
    expect((await b.ask([NAME])).got).toEqual([
      { action: "accept", content: { name: "two" } },
    ]);
    expect(one.asked).toEqual([]);
    const [, both] = await Promise.all([
      a.ask([], { waitMs: 400 }),
      pause(100).then(() => b.ask([NAME])),
    ]);
    expect(both.got).toEqual([{ action: "decline" }]);
    expect([one.asked.length, two.asked.length]).toEqual([0, 1]);
  });

  test("what is secret, or looks like a token, is in no event, no telemetry and not in what the server says back", async () => {
    const PASSWORD = "correct horse battery";
    const TOKEN = `ghp_${"a1".repeat(12)}`;
    const PIN = "73519402";
    const { approve, asked } = person((r) =>
      r.answer({
        answers: {
          pass: { text: PASSWORD },
          note: { text: TOKEN },
          pin: { text: PIN },
          plain: { text: "visible" },
        },
      }),
    );
    const stderr: string[] = [];
    const lines: string[] = [];
    const sink = jsonlSink({ write: async (l) => void lines.push(l) });
    const blobs = memoryKv();
    const telemetry = createTelemetry({
      sinks: [sink],
      content: "full",
      blobs: kvBlobs(blobs),
    });
    const s = server("fx", { resources: [{ uri: "x:0", name: "x" }] });
    const { agent } = await agentWith(
      [s.spec],
      { onStderr: (_, t) => stderr.push(t) },
      {
        approve,
        telemetry,
      },
    );
    const events: unknown[] = [];
    agent.on((e) => events.push(e));
    const { text, result } = await agent.call("fx-ask", {
      requests: [
        form({
          pass: { type: "string", format: "password" },
          note: { type: "string" },
          pin: { type: "integer", sensitive: true },
          plain: { type: "string" },
        }),
      ],
    });
    expect(asked[0]?.questions.map((q) => q.secret)).toEqual([
      true,
      false,
      true,
      false,
    ]);
    // The server got them: it says how many characters, masked where it repeats them.
    expect(text).toContain("visible");
    await until(() => stderr.length > 0, "stderr");
    await telemetry.flush();
    const facts = JSON.stringify([lines, await blobs.list("")]);
    // They were recorded: the call, and what was asked and came of it.
    expect(facts).toContain("mcp.form_answered");
    expect(facts).toContain("visible");
    const all = JSON.stringify([text, result, events, stderr, facts]);
    for (const x of [PASSWORD, TOKEN, PIN]) expect(all).not.toContain(x);

    // Nor in what it has to be read later.
    s.shelve({
      resources: [{ uri: "x:1", name: "x", text: `is ${PASSWORD}` }],
    });
    const read = await agent.call("context_resolve", { ref: "mcp:m/fx/x_3A1" });
    expect(read.text).toContain("is •••");
  });
});

test("over HTTP: asked on the call's own stream, and nothing listed but a resource", async () => {
  const mcp = new Server(
    { name: "http", version: "0" },
    { capabilities: { resources: {}, tools: {} } },
  );
  mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{ name: "ask", inputSchema: { type: "object" as const } }],
  }));
  mcp.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const [params] = req.params.arguments?.requests as [never];
    const roots = await extra
      .sendRequest({ method: "roots/list" }, ListRootsResultSchema)
      .catch((e) => e);
    // The kit declares forms, and answers nothing else.
    if (roots.code !== ErrorCode.MethodNotFound) throw new Error("roots");
    const got = await extra.sendRequest(
      { method: "elicitation/create", params },
      ElicitResultSchema,
    );
    return { content: [{ type: "text", text: JSON.stringify([got]) }] };
  });
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: () => crypto.randomUUID(),
  });
  await mcp.connect(transport);
  const http = Bun.serve({
    port: 0,
    fetch: (req) => transport.handleRequest(req),
  });
  closing(() => http.stop(true));
  const { approve } = person((r) =>
    r.answer({ answers: { name: { text: "Ada" } } }),
  );
  const { ask, mcp: client } = await connect(
    { name: "http", url: `http://127.0.0.1:${http.port}/` },
    { approve },
  );
  // It says it has resources, and does not know how to list them.
  expect(client.resources).toEqual([]);
  expect((await ask([NAME])).got).toEqual([
    { action: "accept", content: { name: "Ada" } },
  ]);
});

test("a secret that is a word of the kit's own is masked in what the server says, not in how things stand", async () => {
  const words = ["may_have_run", "resource_link", "closed", "form_answered"];
  const { approve } = person((r) =>
    r.answer({
      answers: Object.fromEntries(
        words.map((w, i) => [`secret${i}`, { text: w }]),
      ),
    }),
  );
  const { mcp, ask, events } = await connect(
    server("fx", { resources: [] }).spec,
    { approve, timeoutMs: 400 },
  );
  const secrets = form(
    Object.fromEntries(words.map((_, i) => [`secret${i}`, { type: "string" }])),
  );
  expect((await ask([secrets])).text).not.toContain("closed");
  expect((await ask([], { waitMs: 3_000 })).result).toMatchObject({
    error: { code: "timeout", details: { delivery: "may_have_run" } },
  });
  const links = mcp.tools.find((t) => t.name === "links");
  if (!links) throw new Error("no links");
  const { text } = await invoke(links, {}, { scope: {} as never });
  expect(text).toBe("[resource a text/markdown] file:///docs/a.md");
  expect(events.map((e) => e.kind)).toContain("form_answered");
});

describe("a form in the inbox (`inboxApprove`)", () => {
  async function inChat(requests: unknown[]) {
    const inbox = createInbox({ store: createMemoryStore() });
    const approver = inboxApprove({ inbox });
    closing(() => approver.close());
    const { agent } = await agentWith(
      [server().spec],
      {},
      { approve: approver.approve },
      inbox,
    );
    const out = agent.call("fx-ask", { requests });
    let seen = 0;
    /** The next ask, once it is there. */
    const next = async () => {
      let asks = await asksIn(inbox, "chat");
      await until(async () => {
        asks = await asksIn(inbox, "chat");
        return asks.length > seen;
      }, "an ask");
      const a = asks[seen++];
      if (!a) throw new Error("no ask");
      return {
        ...a.ask,
        reply: (text: string) =>
          inbox.append(
            "chat",
            { author: "p", body: { text }, replyTo: a.seq },
            { basis: null },
          ),
      };
    };
    return { out: out.then((o) => JSON.parse(o.text)), next, inbox };
  }

  test("one ask for each field, and again for what does not fit", async () => {
    const { out, next } = await inChat([
      form(
        {
          name: { type: "string", title: "Name" },
          n: { type: "integer" },
          size: {
            type: "string",
            enum: ["s", "l"],
            enumNames: ["Small", "Large"],
          },
          tags: {
            type: "array",
            items: { type: "string", enum: ["x", "y", "z"] },
          },
        },
        ["name", "size"],
        "An order",
      ),
    ]);
    const name = await next();
    expect(name.title).toContain("fx asks: An order\nName");
    expect(name).toMatchObject({ kind: "question", text: true });
    expect(name.options.map((o) => o.id)).toEqual(["form-decline"]);
    await name.reply("Ada");
    const n = await next();
    expect(n.options.map((o) => o.id)).toEqual(["form-skip", "form-decline"]);
    await n.reply("many");
    const size = await next();
    expect(size.options.map((o) => o.label).slice(0, 2)).toEqual([
      "Small",
      "Large",
    ]);
    expect(size.text).toBeUndefined();
    await size.reply("2");
    await (await next()).reply("1, z");
    const again = await next();
    expect(again.title).toBe("n\n(a number)");
    await again.reply("4");
    expect(await out).toEqual([
      {
        action: "accept",
        content: { name: "Ada", n: 4, size: "l", tags: ["x", "z"] },
      },
    ]);
  });

  test("a field left empty; one that only wants a yes; and declined", async () => {
    const { out, next } = await inChat([
      form({ a: { type: "string" } }),
      form({}, [], "Go on?"),
      form({ a: { type: "string" }, b: { type: "string" } }),
    ]);
    await (await next()).reply("Leave empty");
    const yes = await next();
    expect(yes.options.map((o) => o.label)).toEqual([
      "Accept",
      "Decline to answer",
    ]);
    await yes.reply("accept");
    await (await next()).reply("form-decline");
    expect(await out).toEqual([
      { action: "accept", content: {} },
      { action: "accept", content: {} },
      { action: "decline" },
    ]);
  });

  test("one with a secret field is declined, not asked: a reply stays in the record", async () => {
    const { out, inbox } = await inChat([
      form({ a: { type: "string" }, password: { type: "string" } }),
    ]);
    expect(await out).toEqual([{ action: "decline" }]);
    expect(await asksIn(inbox, "chat")).toEqual([]);
  });
});
