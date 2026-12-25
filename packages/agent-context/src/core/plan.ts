/**
 * Plans: the runtime's own todo list, read back from what the agent wrote.
 *
 * Runtimes give the model a todo tool of their own and their system prompts
 * already ask for it on multi-step work. The engine does not compete with
 * it: it reads each new list as it is written and keeps the latest, so a new
 * session can see the list its predecessor left.
 *
 * Shapes read (each call replaces the whole list):
 * - a tool call named `TodoWrite` / `todo_write`: `{ todos: [{ content, status }] }`;
 * - a tool call named `update_plan`: `{ plan: [{ step, status }] }`;
 * - a frame `turn/plan/updated`: `params.plan` as above;
 * - a frame `plan` (an ACP session update): `entries: [{ content, status }]`.
 *
 * Statuses fold into pending / active / done; cancelled and deleted steps
 * leave the list.
 *
 * Pure: no IO.
 */

export type StepState = "pending" | "active" | "done";

export interface PlanStep {
  text: string;
  state: StepState;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z]/g, "");

const TOOLS: Record<string, "todos" | "plan"> = {
  todowrite: "todos",
  updateplan: "plan",
};

/** The steps a plan tool call wrote, or null when the call is not one. */
export function parsePlanCall(
  tool: string,
  input: string | undefined,
): PlanStep[] | null {
  const name = tool.split(/[./:]/).pop() ?? tool;
  const kind = TOOLS[norm(name)];
  if (!kind || input === undefined) return null;
  const json = parse(input);
  if (!json) return null;
  return kind === "todos"
    ? steps(json.todos, "content")
    : steps(json.plan, "step");
}

/** The steps a native plan frame carries, or null when it is not one. */
export function parsePlanFrame(
  type: string,
  native: unknown,
): PlanStep[] | null {
  const n = record(native);
  if (!n) return null;
  if (type === "turn/plan/updated")
    return steps(record(n.params)?.plan, "step");
  if (type === "plan") {
    const update = record(n.update) ?? record(record(n.params)?.update) ?? n;
    if (update.sessionUpdate !== undefined && update.sessionUpdate !== "plan")
      return null;
    return steps(update.entries, "content");
  }
  return null;
}

function steps(list: unknown, textKey: string): PlanStep[] | null {
  if (!Array.isArray(list)) return null;
  const out: PlanStep[] = [];
  for (const item of list) {
    const r = record(item);
    if (!r) continue;
    const text =
      typeof r[textKey] === "string" ? (r[textKey] as string).trim() : "";
    if (text === "") continue;
    const state = stateOf(r.status);
    if (state) out.push({ text, state });
  }
  return out;
}

function stateOf(status: unknown): StepState | null {
  switch (typeof status === "string" ? norm(status) : "pending") {
    case "inprogress":
    case "active":
    case "running":
      return "active";
    case "completed":
    case "complete":
    case "done":
      return "done";
    case "cancelled":
    case "canceled":
    case "deleted":
    case "removed":
      return null;
    default:
      return "pending";
  }
}

function parse(text: string): Record<string, unknown> | null {
  try {
    return record(JSON.parse(text));
  } catch {
    return null;
  }
}

function record(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}
