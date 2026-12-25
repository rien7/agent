import { describe, expect, test } from "bun:test";
import { parsePlanCall, parsePlanFrame } from "../src/core/index.ts";

describe("plans", () => {
  test("TodoWrite: statuses fold, cancelled steps leave", () => {
    const input = JSON.stringify({
      todos: [
        { content: "a", status: "completed", activeForm: "A" },
        { content: "b", status: "in_progress" },
        { content: "c", status: "pending" },
        { content: "d", status: "cancelled" },
        { content: " ", status: "pending" },
      ],
    });
    expect(parsePlanCall("TodoWrite", input)).toEqual([
      { text: "a", state: "done" },
      { text: "b", state: "active" },
      { text: "c", state: "pending" },
    ]);
  });

  test("update_plan, with a namespaced tool name and codex statuses", () => {
    const input = JSON.stringify({
      explanation: "x",
      plan: [
        { step: "one", status: "inProgress" },
        { step: "two", status: "pending" },
      ],
    });
    expect(parsePlanCall("functions.update_plan", input)).toEqual([
      { text: "one", state: "active" },
      { text: "two", state: "pending" },
    ]);
  });

  test("other tools, missing or broken input are not plans; an empty list is", () => {
    expect(parsePlanCall("Bash", '{"command":"ls"}')).toBeNull();
    expect(parsePlanCall("TodoWrite", undefined)).toBeNull();
    expect(parsePlanCall("TodoWrite", "{not json")).toBeNull();
    expect(parsePlanCall("TodoWrite", '{"todos":[]}')).toEqual([]);
  });

  test("native frames: codex turn/plan/updated and an ACP plan update", () => {
    expect(
      parsePlanFrame("turn/plan/updated", {
        method: "turn/plan/updated",
        params: { turnId: "t", plan: [{ step: "s", status: "completed" }] },
      }),
    ).toEqual([{ text: "s", state: "done" }]);
    expect(
      parsePlanFrame("plan", {
        sessionId: "x",
        update: {
          sessionUpdate: "plan",
          entries: [{ content: "e", priority: "high", status: "in_progress" }],
        },
      }),
    ).toEqual([{ text: "e", state: "active" }]);
    expect(
      parsePlanFrame("plan", {
        update: { sessionUpdate: "agent_message_chunk" },
      }),
    ).toBeNull();
    expect(parsePlanFrame("item/started", {})).toBeNull();
  });
});
