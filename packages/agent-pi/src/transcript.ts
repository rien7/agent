/**
 * Repairing a recorded transcript before a session goes on from it.
 *
 * A tool call and its result are two messages, saved one after the other: a
 * process that dies between them leaves a call nobody answered. The call may
 * have taken effect, so it is never run again; it gets a result that says its
 * outcome is unknown. A result whose call is not there has nothing to answer
 * and is dropped.
 *
 * An answer that failed or was aborted is not replayed to the model, its
 * calls included: they never ran, so they are given no result.
 *
 * Pure: no IO, no clock.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  AssistantMessage,
  ToolResultMessage,
} from "@earendil-works/pi-ai";

/** What the model reads for a call whose result was lost. */
export const LOST_RESULT =
  "No result: the process ended while this call was running, so whether it took effect is unknown. Do not assume that it did or did not: check before relying on it, and before calling it again.";

export interface TranscriptRepair {
  messages: AgentMessage[];
  /** Calls given a result that says the outcome is unknown. */
  answered: { callId: string; tool: string }[];
  /** Results dropped: their call is not there, or was answered already. */
  dropped: { callId: string; tool: string }[];
}

const roleOf = (m: AgentMessage) => (m as { role?: string }).role;

/** `messages` with every tool call answered and every result answering one; a valid transcript is unchanged. */
export function repairTranscript(
  messages: readonly AgentMessage[],
): TranscriptRepair {
  const out: AgentMessage[] = [];
  const answered: TranscriptRepair["answered"] = [];
  const dropped: TranscriptRepair["dropped"] = [];
  /** The last answer's calls without a result yet. */
  let open = new Map<string, string>();
  /** Where a missing result goes: after the call, and after its other results. */
  let at = 0;
  let timestamp = 0;
  const close = () => {
    const lost = [...open].map(
      ([toolCallId, toolName]): ToolResultMessage => ({
        role: "toolResult",
        toolCallId,
        toolName,
        content: [{ type: "text", text: LOST_RESULT }],
        isError: true,
        timestamp,
      }),
    );
    out.splice(at, 0, ...lost);
    for (const r of lost)
      answered.push({ callId: r.toolCallId, tool: r.toolName });
    open = new Map();
  };
  for (const m of messages) {
    const role = roleOf(m);
    if (role === "toolResult") {
      const r = m as ToolResultMessage;
      if (!open.delete(r.toolCallId)) {
        dropped.push({ callId: r.toolCallId, tool: r.toolName });
        continue;
      }
      out.push(m);
      at = out.length;
      continue;
    }
    // Nothing answers a call once the conversation went on.
    if (role === "assistant" || role === "user") close();
    out.push(m);
    if (role !== "assistant") continue;
    const a = m as AssistantMessage;
    if (a.stopReason === "error" || a.stopReason === "aborted") continue;
    for (const c of a.content)
      if (c.type === "toolCall") open.set(c.id, c.name);
    at = out.length;
    timestamp = a.timestamp;
  }
  close();
  return { messages: out, answered, dropped };
}
