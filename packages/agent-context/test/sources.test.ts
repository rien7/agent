import { describe, expect, test } from "bun:test";
import {
  applyTrace,
  type ContextScope,
  openTrace,
  type Trace,
  type TraceEvent,
} from "../src/core/index.ts";
import { traceSource } from "../src/sources/index.ts";
import { scriptedResolver, scriptedSource } from "../src/testing.ts";
import { sourceContract } from "../src/testkit.ts";

const now = "2026-12-25T12:00:00.000Z";
const opening = (
  o: Partial<NonNullable<ContextScope["opening"]>> = {},
): ContextScope => ({
  conversation: "c",
  now,
  opening: { reason: "recycle", warm: true, previous: "s1", ...o },
});
const turn: ContextScope = { conversation: "c", now };

describe("trace source", () => {
  const at = "2026-12-25T11:30:00.000Z";
  const events: TraceEvent[] = [
    {
      kind: "tool_started",
      at,
      callId: "p",
      tool: "TodoWrite",
      input: JSON.stringify({
        todos: [
          { content: "a", status: "completed" },
          { content: "b", status: "in_progress" },
          { content: "c", status: "pending" },
        ],
      }),
    },
    { kind: "tool_ended", at, callId: "p", failed: false },
    {
      kind: "tool_started",
      at,
      callId: "1",
      tool: "Bash",
      input: '{"command":"make"}',
    },
    { kind: "tool_ended", at, callId: "1", failed: true },
    { kind: "text", at, text: "next: fix the build" },
    { kind: "turn_ended", at },
  ];
  const trace: Trace = events.reduce(applyTrace, openTrace("c", "s1"));
  const source = traceSource({ read: async () => trace });

  test("warm: open todo steps, actions, last notes", async () => {
    const blocks = await source.blocks(opening());
    expect(blocks.map((b) => b.id)).toEqual([
      "trace.plan",
      "trace.actions",
      "trace.note.0",
    ]);
    expect(blocks[0]?.text).toBe("[~] b\n[ ] c");
    expect(blocks[0]?.attrs).toEqual({ at, open: "2/3" });
    expect(blocks[0]?.standing).toBe("own");
    expect(blocks[1]?.text).toBe("11:30:00 TodoWrite\n! 11:30:00 Bash make");
    expect(blocks[1]?.attrs?.failed).toBe("1");
    expect(blocks[2]?.text).toBe("next: fix the build");
  });

  test("cold: actions only; old plans and other sessions are not shown", async () => {
    expect(
      (await source.blocks(opening({ warm: false }))).map((b) => b.id),
    ).toEqual(["trace.actions"]);
    expect(await source.blocks(opening({ previous: "s0" }))).toEqual([]);
    expect(await source.blocks(opening({ reason: "new" }))).toEqual([]);
    expect(await source.blocks(turn)).toEqual([]);
    const late = await source.blocks({
      ...opening(),
      now: "2026-12-25T14:00:00.000Z",
    });
    expect(late.map((b) => b.id)).toEqual(["trace.actions", "trace.note.0"]);
  });
});

describe("source contract", () => {
  const scopes = [turn, opening(), opening({ warm: false, trigger: "m" })];
  describe("trace", () => {
    const trace = openTrace("c", "s1");
    sourceContract(test, () => ({
      source: traceSource({ read: async () => trace }),
      scopes,
    }));
  });
  describe("scripted", () => {
    sourceContract(test, () => ({
      source: scriptedSource("memory", {
        blocks: () => [
          {
            id: "memory.index",
            source: "memory",
            delivery: "stable",
            text: "x",
            ref: "mem:doc/1",
          },
        ],
      }),
      scopes,
      resolvers: [scriptedResolver(["mem:doc"], { "mem:doc/1": "x" })],
    }));
  });
  test("the contract catches a source that misnames its blocks", async () => {
    const checks: [string, () => Promise<void>][] = [];
    sourceContract(
      (name, fn) => checks.push([name, fn]),
      () => ({
        source: scriptedSource("a", {
          blocks: () => [
            { id: "x", source: "b", delivery: "opening", text: "t" },
          ],
        }),
        scopes: [turn],
      }),
    );
    const results = await Promise.allSettled(checks.map(([, fn]) => fn()));
    expect(results.filter((r) => r.status === "rejected").length).toBe(2);
  });
});
