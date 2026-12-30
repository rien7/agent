/**
 * Reminders: the agent sets one for a time; when it is due, its text is
 * written into a stream as the clock (a `system` member), which wakes the
 * agent like any entry. Kept in a `ReminderStore` (default: the plugin's
 * `ctx.kv`), so they survive a restart; one that came due while down fires
 * at start.
 *
 * The stream is the one the turn is about when it is set (or `stream`), so
 * it works in a chat, a group or a task alike.
 *
 * Used by mount point (`Mounts`), one may be filed under a mount point: it
 * is kept with it, the list shows it, and what is written when it is due
 * says it.
 *
 * Of several runs of the agent (`AgentOptions.runs`) each lists and cancels
 * those it set, and the main one all.
 */

import type { Member } from "@rien7/agent-inbox";
import { defineTool, fail, ok, s } from "@rien7/agent-tools";
import { kitDefaults } from "../defaults.ts";
import { postAs } from "../post.ts";
import { kvRows } from "../rows.ts";
import { isObject, isString } from "../shape.ts";
import { checkKv } from "../stores.ts";
import type { AgentPlugin, KeyValue, TurnScope } from "../types.ts";

export interface Reminder {
  id: string;
  stream: string;
  /** ISO time it is due. */
  at: string;
  text: string;
  /** The mount point it is filed under (`MountPoint.id`). */
  mount?: string;
  /** The agent's run that set it, where that is not the main one. */
  run?: string;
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

const isReminder = (v: unknown): v is Reminder =>
  isObject(v) &&
  [v.id, v.stream, v.at, v.text].every(isString) &&
  (v.mount === undefined || isString(v.mount)) &&
  (v.run === undefined || isString(v.run)) &&
  !Number.isNaN(Date.parse(v.at as string));

/**
 * A reminder store over a key-value store: one key each, `<key>/<id>`, so
 * any number may be set at once. The array an earlier version kept at `key`
 * is read too, and goes as its reminders do.
 */
export function kvReminderStore(kv: KeyValue, key: string): ReminderStore {
  return kvRows(checkKv(kv), { key, id: (r) => r.id, is: isReminder });
}

export interface RemindersOptions {
  /** Default: `kvReminderStore(ctx.kv(), kitDefaults.reminders.storeKey)`. */
  store?: ReminderStore;
  /** Every reminder of the main run goes here; default, and for its other runs always: the stream the turn is about. */
  stream?: string;
  /** Who writes them. Default: kitDefaults.reminders.clock. */
  clock?: Member;
  /** What is written when one is due. `mount`: what its mount point is called now, when it has one. Default: its text, and under it the mount point as `(<param>: <name>)`. */
  text?: (r: Reminder, mount: string | undefined) => string;
  id?: () => string;
}

const MAX_DELAY = 2 ** 31 - 1;

export function reminders(options: RemindersOptions = {}): AgentPlugin {
  const clock: Member = options.clock ?? { ...kitDefaults.reminders.clock };
  let n = 0;
  const newId =
    options.id ?? (() => `r${Date.now().toString(36)}${(++n).toString(36)}`);
  return {
    name: "reminders",
    runs: true,
    setup(ctx) {
      const store =
        options.store ??
        kvReminderStore(ctx.kv(), kitDefaults.reminders.storeKey);
      const { mounts } = ctx;
      const nameOf = (r: Reminder) =>
        r.mount === undefined ? undefined : (mounts?.name(r.mount) ?? r.mount);
      const under = (r: Reminder) =>
        `${mounts?.param ?? kitDefaults.mounts.param}: ${nameOf(r)}`;
      const said =
        options.text ??
        ((r: Reminder) =>
          r.mount === undefined ? r.text : `${r.text}\n(${under(r)})`);
      const timers = new Map<string, ReturnType<typeof setTimeout>>();
      let stopped = false;

      async function fire(r: Reminder) {
        timers.delete(r.id);
        if (!(await ctx.inbox.stream(r.stream))) return store.remove(r.id);
        await postAs(ctx.inbox, r.stream, clock, {
          text: said(r, nameOf(r)),
          data: {
            reminder: r.id,
            at: r.at,
            ...(r.mount === undefined ? {} : { mount: r.mount }),
          },
        });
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

      const scope = (t: TurnScope) => t;
      const has = (r: Reminder, t: TurnScope) =>
        t.run === undefined || r.run === t.run;
      return {
        owns: { schedule: true },
        tools: [
          {
            mounts: { as: "label" },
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
                run: async (input, c: { scope: TurnScope }) => {
                  const at = Date.parse(input.at);
                  if (Number.isNaN(at))
                    return fail("invalid_input", "not a time: use ISO 8601", {
                      issues: [{ path: "at", message: "not a time" }],
                    });
                  const { run } = c.scope;
                  const stream =
                    (run === undefined ? options.stream : undefined) ??
                    c.scope.stream;
                  if (!stream)
                    return fail("invalid_input", "no stream for the reminder");
                  const r: Reminder = {
                    id: newId(),
                    stream,
                    at: new Date(at).toISOString(),
                    text: input.text,
                    ...(c.scope.mount === undefined
                      ? {}
                      : { mount: c.scope.mount }),
                    ...(run === undefined ? {} : { run }),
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
                run: async (_input, c: { scope: TurnScope }) => {
                  const { mount } = c.scope;
                  const all = (await store.all())
                    .filter(
                      (r) =>
                        has(r, c.scope) &&
                        (mount === undefined || r.mount === mount),
                    )
                    .sort((a, b) => a.at.localeCompare(b.at));
                  return ok(
                    all,
                    all.length
                      ? all
                          .map(
                            (r) =>
                              `${r.id} ${r.at}${r.mount === undefined ? "" : ` (${under(r)})`}: ${r.text}`,
                          )
                          .join("\n")
                      : "No reminders.",
                  );
                },
              }),
            ],
            scope,
          },
          {
            mounts: { as: "none" },
            tools: [
              defineTool({
                name: "reminder_cancel",
                description: "Cancel a reminder by its id.",
                input: s.object({ id: s.string() }),
                effect: "write",
                idempotent: true,
                leeway: "narrows",
                run: async (input, c: { scope: TurnScope }) => {
                  if (c.scope.run !== undefined) {
                    const r = (await store.all()).find(
                      (x) => x.id === input.id,
                    );
                    if (r && !has(r, c.scope))
                      return fail("not_found", `no reminder ${input.id}`);
                  }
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
