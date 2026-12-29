import { describe, expect, test } from "bun:test";
import {
  applyTrace,
  openTrace,
  TRACE_ACTIONS,
  TRACE_PATHS,
  type Trace,
  type TraceEvent,
  traceSession,
} from "../src/core/index.ts";

const run = (events: TraceEvent[], t: Trace = openTrace("c", "s1")) =>
  events.reduce(applyTrace, t);
const at = "2026-12-25T10:00:00.000Z";

describe("trace", () => {
  test("actions keep their detail and failure; text after the last call is the note", () => {
    const t = run([
      { kind: "text", at, text: "looking" },
      {
        kind: "tool_started",
        at,
        callId: "1",
        tool: "Bash",
        input: '{"command":"npm test\\nmore"}',
      },
      { kind: "tool_ended", at, callId: "1", failed: true },
      { kind: "tool_started", at, callId: "2", tool: "Read" },
      { kind: "tool_input", at, callId: "2", input: '{"file_path":"/a/b.ts"}' },
      { kind: "tool_ended", at, callId: "2", failed: false },
      { kind: "text", at, text: "done " },
      { kind: "text", at, text: "here" },
      { kind: "turn_ended", at },
    ]);
    expect(t.actions).toEqual([
      { at, session: "s1", tool: "Bash", detail: "npm test", failed: true },
      { at, session: "s1", tool: "Read", detail: "/a/b.ts" },
    ]);
    expect(t.notes).toEqual([{ at, session: "s1", text: "done here" }]);
    expect(t.open).toEqual({});
    expect(t.text).toBe("");
  });

  test("a todo call sets the plan as soon as its input is known", () => {
    const input = JSON.stringify({
      todos: [{ content: "x", status: "pending" }],
    });
    const t = run([
      { kind: "tool_started", at, callId: "1", tool: "TodoWrite" },
    ]);
    expect(t.plan).toBeNull();
    const u = applyTrace(t, { kind: "tool_input", at, callId: "1", input });
    expect(u.plan).toEqual({
      steps: [{ text: "x", state: "pending" }],
      at,
      session: "s1",
    });
    const v = applyTrace(u, { kind: "plan", at, steps: [] });
    expect(v.plan?.steps).toEqual([]);
  });

  test("bounded; a new session drops what was in flight and keeps the record", () => {
    const events: TraceEvent[] = [];
    for (let i = 0; i < TRACE_ACTIONS + 5; i++)
      events.push(
        { kind: "tool_started", at, callId: `${i}`, tool: `t${i}` },
        { kind: "tool_ended", at, callId: `${i}`, failed: false },
      );
    events.push({ kind: "tool_started", at, callId: "open", tool: "x" });
    const t = run(events);
    expect(t.actions.length).toBe(TRACE_ACTIONS);
    expect(t.actions[0]?.tool).toBe("t5");
    const u = traceSession(t, "s2");
    expect(u.open).toEqual({});
    expect(u.actions.length).toBe(TRACE_ACTIONS);
    expect(traceSession(u, "s2")).toBe(u);
    expect(
      applyTrace(u, { kind: "tool_ended", at, callId: "open", failed: false }),
    ).toBe(u);
  });

  const call = (id: string, input: unknown, failed = false): TraceEvent[] => [
    {
      kind: "tool_started",
      at,
      callId: id,
      tool: "t",
      input: typeof input === "string" ? input : JSON.stringify(input),
    },
    { kind: "tool_ended", at, callId: id, failed },
  ];

  test("files calls were about: path and file_path, each once, not of failed calls", () => {
    expect(run(call("0", { command: "ls" })).paths).toBeUndefined();
    const t = run([
      ...call("1", { file_path: "/r/a.ts" }),
      ...call("2", { path: "b.ts", command: "x" }),
      ...call("3", { path: "gone.ts" }, true),
      ...call("4", "not json"),
      ...call("5", { path: ["c.ts"], file_path: 4 }),
      ...call("6", { path: "two\nlines" }),
      ...call("7", { file_path: "/r/a.ts" }),
    ]);
    expect(t.paths).toEqual(["b.ts", "c.ts", "/r/a.ts"]);
    // What the conversation was about outlives the session.
    expect(traceSession(t, "s2").paths).toEqual(t.paths);
  });

  test("the files kept are bounded, the latest last", () => {
    const events: TraceEvent[] = [];
    for (let i = 0; i < TRACE_PATHS + 3; i++)
      events.push(...call(`${i}`, { path: `f${i}` }));
    const paths = run(events).paths ?? [];
    expect(paths).toHaveLength(TRACE_PATHS);
    expect([paths[0], paths.at(-1)]).toEqual(["f3", `f${TRACE_PATHS + 2}`]);
  });
});
