/**
 * Reminders: the agent sets one for a time; when it is due, its text is
 * written into a stream as the clock (a `system` member), which wakes the
 * agent like any entry. Kept in a `ReminderStore`, so they survive a
 * restart; one that came due while down fires at start.
 *
 * The stream is the one the turn is about when it is set (or `stream`), so
 * it works in a chat, a group or a task alike.
 */

import type { Member } from "@rien7/agent-inbox";
import { defineTool, fail, ok, s } from "@rien7/agent-tools";
import type { AgentPlugin } from "../types.ts";

export interface Reminder {
  id: string;
  stream: string;
  /** ISO time it is due. */
  at: string;
  text: string;
}

export interface ReminderStore {
  all(): Promise<Reminder[]>;
  put(r: Reminder): Promise<void>;
  remove(id: string): Promise<void>;
}

export function memoryReminderStore(): ReminderStore {
  const m = new Map<string, Reminder>();
  return {
    all: async () => [...m.values()].map((r) => ({ ...r })),
    put: async (r) => void m.set(r.id, { ...r }),
    remove: async (id) => void m.delete(id),
  };
}

/** A reminder store over any JSON key-value store (a `ContextStore`, say). */
export function kvReminderStore(
  kv: {
    get(key: string): Promise<unknown>;
    put(key: string, value: unknown): Promise<void>;
  },
  key: string,
): ReminderStore {
  const load = async () =>
    ((await kv.get(key)) as Reminder[] | undefined) ?? [];
  return {
    all: load,
    put: async (r) =>
      kv.put(key, [...(await load()).filter((x) => x.id !== r.id), r]),
    remove: async (id) =>
      kv.put(
        key,
        (await load()).filter((x) => x.id !== id),
      ),
  };
}

export interface RemindersOptions {
  store?: ReminderStore;
  /** Every reminder goes here; default: the stream the turn is about. */
  stream?: string;
  /** Who writes them; default `{ id: "clock", kind: "system", name: "reminder" }`. */
  clock?: Member;
  id?: () => string;
}

const MAX_DELAY = 2 ** 31 - 1;

export function reminders(options: RemindersOptions = {}): AgentPlugin {
  const store = options.store ?? memoryReminderStore();
  const clock: Member = options.clock ?? {
    id: "clock",
    kind: "system",
    name: "reminder",
  };
  let n = 0;
  const newId =
    options.id ?? (() => `r${Date.now().toString(36)}${(++n).toString(36)}`);
  return {
    name: "reminders",
    setup(ctx) {
      const timers = new Map<string, ReturnType<typeof setTimeout>>();
      let stopped = false;

      async function fire(r: Reminder) {
        timers.delete(r.id);
        const st = await ctx.inbox.stream(r.stream);
        if (!st) return store.remove(r.id);
        if (!st.members.some((m) => m.id === clock.id))
          await ctx.inbox.saveStream({
            ...st,
            members: [...st.members, clock],
          });
        await ctx.inbox.append(
          r.stream,
          {
            author: clock.id,
            body: { text: r.text, data: { reminder: r.id, at: r.at } },
          },
          { basis: null },
        );
        await store.remove(r.id);
      }

      function arm(r: Reminder) {
        if (stopped) return;
        const old = timers.get(r.id);
        if (old) clearTimeout(old);
        const ms = Date.parse(r.at) - ctx.now().getTime();
        timers.set(
          r.id,
          setTimeout(
            () => {
              if (ms > MAX_DELAY) arm(r);
              else void fire(r).catch(() => undefined);
            },
            Math.max(0, Math.min(ms, MAX_DELAY)),
          ),
        );
      }

      const scope = (t: { stream?: string }) => t;
      return {
        owns: { schedule: true },
        tools: [
          {
            tools: [
              defineTool({
                name: "remind",
                description:
                  "Set a reminder. At that time its text arrives in the stream as a message from the reminder clock (by default the stream this turn is about), and you decide then what to do.",
                input: s.object({
                  at: s.string().describe("When: an ISO time with its offset."),
                  text: s.string({ min: 1 }),
                }),
                effect: "write",
                run: async (input, c) => {
                  const at = Date.parse(input.at);
                  if (Number.isNaN(at))
                    return fail("invalid_input", "not a time: use ISO 8601", {
                      issues: [{ path: "at", message: "not a time" }],
                    });
                  const stream = options.stream ?? c.scope.stream;
                  if (!stream)
                    return fail("invalid_input", "no stream for the reminder");
                  const r: Reminder = {
                    id: newId(),
                    stream,
                    at: new Date(at).toISOString(),
                    text: input.text,
                  };
                  await store.put(r);
                  arm(r);
                  return ok(r, `Set ${r.id} for ${r.at}.`);
                },
              }),
              defineTool({
                name: "reminder_list",
                description: "List the reminders set and not yet due.",
                input: s.object({}),
                effect: "read",
                idempotent: true,
                run: async () => {
                  const all = (await store.all()).sort((a, b) =>
                    a.at.localeCompare(b.at),
                  );
                  return ok(
                    all,
                    all.length
                      ? all.map((r) => `${r.id} ${r.at}: ${r.text}`).join("\n")
                      : "No reminders.",
                  );
                },
              }),
              defineTool({
                name: "reminder_cancel",
                description: "Cancel a reminder by its id.",
                input: s.object({ id: s.string() }),
                effect: "write",
                idempotent: true,
                run: async (input) => {
                  const t = timers.get(input.id);
                  if (t) clearTimeout(t);
                  timers.delete(input.id);
                  await store.remove(input.id);
                  return ok({ id: input.id }, "Cancelled.");
                },
              }),
            ],
            scope,
          },
        ],
        async start() {
          stopped = false;
          for (const r of await store.all()) arm(r);
        },
        async close() {
          stopped = true;
          for (const t of timers.values()) clearTimeout(t);
          timers.clear();
        },
      };
    },
  };
}
