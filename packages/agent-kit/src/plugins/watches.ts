/**
 * Watches: a time to look at something again, set by the agent ("check how
 * the delivery is doing at three") or by its host ("look at this deadline an
 * hour before"). Unlike a reminder, what is written when one is due is not
 * fixed when it is set: the host's `look` sees it then, and says what is the
 * case now (or that there is nothing to look at any more, or when to look
 * again). The entry is written as the watch clock (a `system` member), and
 * wakes the agent as something that happened; a host with a screen may have
 * it decide instead (`wake: "screen"`).
 *
 * Kept in a `WatchStore` (default: the plugin's `ctx.kv`), so they survive a
 * restart; one that came due while down is looked at on start.
 *
 * The agent's tools list and cancel only the agent's own; the host's are
 * set, cancelled and listed with the plugin's own methods (`Watches.set`).
 * Of several runs of the agent (`AgentOptions.runs`) each lists and cancels
 * those it set, and the main one all.
 */

import type { EntryWake, Member } from "@rien7/agent-inbox";
import { defineTool, fail, ok, s } from "@rien7/agent-tools";
import { kitDefaults } from "../defaults.ts";
import { postAs } from "../post.ts";
import { kvRows } from "../rows.ts";
import { isObject, isString } from "../shape.ts";
import { checkKv } from "../stores.ts";
import type { AgentPlugin, KeyValue, TurnScope } from "../types.ts";

export interface Watch {
  id: string;
  stream: string;
  /** ISO time it is due. */
  at: string;
  /** What to look at, in words. */
  about: string;
  /** Who set it: the agent with its tool, or the host (`Watches.set`). */
  by: "agent" | "host";
  /** The host's own tag for it: what it is about, for `look`. */
  of?: string;
  /** The agent's run that set it, where that is not the main one. */
  run?: string;
}

/** What `look` saw when a watch came due. */
export interface WatchLook {
  /** What is the case now, written under the watch's `about`. */
  text?: string;
  /** Look again then (ISO): the watch stays, due at this time. */
  again?: string;
  /** Nothing worth writing this time (with `again`, it is looked at again then). */
  skip?: true;
}

export interface WatchStore {
  all(): Promise<Watch[]>;
  put(w: Watch): Promise<void>;
  remove(id: string): Promise<void>;
}

export function memoryWatchStore(): WatchStore {
  const m = new Map<string, Watch>();
  return {
    all: async () => [...m.values()].map((w) => ({ ...w })),
    put: async (w) => void m.set(w.id, { ...w }),
    remove: async (id) => void m.delete(id),
  };
}

const isWatch = (v: unknown): v is Watch =>
  isObject(v) &&
  [v.id, v.stream, v.at, v.about].every(isString) &&
  (v.by === "agent" || v.by === "host") &&
  (v.of === undefined || isString(v.of)) &&
  (v.run === undefined || isString(v.run)) &&
  !Number.isNaN(Date.parse(v.at as string));

/** A watch store over a key-value store: one key each, `<key>/<id>`. */
export function kvWatchStore(kv: KeyValue, key: string): WatchStore {
  return kvRows(checkKv(kv), { key, id: (w) => w.id, is: isWatch });
}

export interface WatchesOptions {
  /** Default: `kvWatchStore(ctx.kv(), kitDefaults.watches.storeKey)`. */
  store?: WatchStore;
  /** Where the agent's watches go; default, and for its other runs always: the stream the turn is about. */
  stream?: string;
  /** Who writes them. Default: kitDefaults.watches.clock. */
  clock?: Member;
  /**
   * What is the case now, when a watch is due. null: nothing to look at any
   * more, so nothing is written and the watch goes. It throws: it is tried
   * again after `retryMs`. `skip`: nothing is written this time. Default:
   * nothing more than the watch's `about`.
   */
  look?: (w: Watch, signal: AbortSignal) => Promise<WatchLook | null>;
  /** What is written. Default: its `about`, and under it what `look` saw. */
  text?: (w: Watch, seen: WatchLook) => string;
  /** How the entry wakes the agent. Default: kitDefaults.watches.wake. */
  wake?: EntryWake;
  /** After a `look` that threw, try again this long after. Default: kitDefaults.watches.retryMs. */
  retryMs?: number;
  id?: () => string;
}

export interface Watches extends AgentPlugin {
  /** Set or move a watch of the host's (`by: "host"`); its `id` is the host's to pick, so setting it again moves it. */
  set(w: Omit<Watch, "by" | "run">): Promise<Watch>;
  /** Cancel a watch, the host's or the agent's. */
  cancel(id: string): Promise<void>;
  /** Every watch set and not yet due, soonest first. */
  list(): Promise<Watch[]>;
}

/** Whether a plugin is this one, however it was made. */
export const isWatches = (p: AgentPlugin): p is Watches =>
  p.name === "watches" && "set" in p && "list" in p;

const MAX_DELAY = 2 ** 31 - 1;

export function watches(options: WatchesOptions = {}): Watches {
  const d = kitDefaults.watches;
  const clock: Member = options.clock ?? { ...d.clock };
  const wake = options.wake ?? d.wake;
  const retryMs = options.retryMs ?? d.retryMs;
  let n = 0;
  const newId =
    options.id ?? (() => `w${Date.now().toString(36)}${(++n).toString(36)}`);
  const said =
    options.text ??
    ((w: Watch, seen: WatchLook) =>
      seen.text ? `${w.about}\n\n${seen.text}` : w.about);

  let on: ReturnType<typeof install> | null = null;
  const installed = () => {
    if (!on) throw new Error("watches is not set up");
    return on;
  };

  function install(
    store: WatchStore,
    ctx: { now(): Date; inbox: Parameters<typeof postAs>[0] },
  ) {
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    let stopped = true;
    let abort = new AbortController();

    const disarm = (id: string) => {
      const t = timers.get(id);
      if (t) clearTimeout(t);
      timers.delete(id);
    };

    async function due(w: Watch) {
      timers.delete(w.id);
      // It may have been moved or cancelled since it was armed.
      const now = (await store.all()).find((x) => x.id === w.id);
      if (!now || now.at !== w.at || stopped) return;
      if (!(await ctx.inbox.stream(w.stream))) return store.remove(w.id);
      let seen: WatchLook | null;
      try {
        seen = options.look ? await options.look(w, abort.signal) : {};
      } catch {
        if (stopped) return;
        return arm(w, ctx.now().getTime() + retryMs);
      }
      if (stopped) return;
      const again =
        seen?.again === undefined ? Number.NaN : Date.parse(seen.again);
      if (seen && !seen.skip)
        await postAs(
          ctx.inbox,
          w.stream,
          clock,
          {
            text: said(w, seen),
            data: {
              watch: w.id,
              by: w.by,
              at: w.at,
              ...(w.of === undefined ? {} : { of: w.of }),
            },
          },
          `watch:${w.id}:${w.at}`,
          { kind: "event", wake },
        );
      // Set again by the host meanwhile: that one stands.
      const after = (await store.all()).find((x) => x.id === w.id);
      if (after && after.at !== w.at) return;
      if (seen && !Number.isNaN(again) && again > Date.parse(w.at)) {
        const next = { ...w, at: new Date(again).toISOString() };
        await store.put(next);
        arm(next);
      } else await store.remove(w.id);
    }

    function arm(w: Watch, when = Date.parse(w.at)) {
      if (stopped) return;
      disarm(w.id);
      const ms = when - ctx.now().getTime();
      timers.set(
        w.id,
        setTimeout(
          () => {
            if (ms > MAX_DELAY) arm(w, when);
            else void due(w).catch(() => undefined);
          },
          Math.max(0, Math.min(ms, MAX_DELAY)),
        ),
      );
    }

    return {
      store,
      arm,
      async put(w: Watch) {
        await store.put(w);
        arm(w);
        return w;
      },
      async cancel(id: string) {
        disarm(id);
        await store.remove(id);
      },
      async start() {
        stopped = false;
        abort = new AbortController();
        for (const w of await store.all()) arm(w);
      },
      close() {
        stopped = true;
        abort.abort();
        for (const t of timers.values()) clearTimeout(t);
        timers.clear();
      },
    };
  }

  const soonest = (all: Watch[]) =>
    all.sort((a, b) => a.at.localeCompare(b.at));

  return {
    name: "watches",
    runs: true,
    set: async (w) => {
      const at = Date.parse(w.at);
      if (Number.isNaN(at)) throw new Error(`not a time: ${w.at}`);
      return installed().put({
        id: w.id,
        stream: w.stream,
        at: new Date(at).toISOString(),
        about: w.about,
        by: "host",
        ...(w.of === undefined ? {} : { of: w.of }),
      });
    },
    cancel: (id) => installed().cancel(id),
    list: async () => soonest(await installed().store.all()),
    setup(ctx) {
      const store =
        options.store ?? kvWatchStore(ctx.kv(), kitDefaults.watches.storeKey);
      const me = install(store, ctx);
      on = me;
      const scope = (t: TurnScope) => t;
      const has = (w: Watch, t: TurnScope) =>
        w.by === "agent" && (t.run === undefined || w.run === t.run);
      return {
        owns: { schedule: true },
        tools: [
          {
            mounts: { as: "none" },
            tools: [
              defineTool({
                name: "watch",
                description:
                  "Look at something again later: at that time you are told what you wanted to look at, with what is known of it then, and you decide whether to do anything. For following up on something that may change (a reply that has not come, a delivery, a plan for the evening); for a fixed message at a time, use a reminder.",
                input: s.object({
                  at: s.string().describe("When: an ISO time with its offset."),
                  about: s
                    .string({ min: 1 })
                    .describe("What to look at then, and why."),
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
                    return fail("invalid_input", "no stream for the watch");
                  const w = await me.put({
                    id: newId(),
                    stream,
                    at: new Date(at).toISOString(),
                    about: input.about,
                    by: "agent",
                    ...(run === undefined ? {} : { run }),
                  });
                  return ok(w, `Watching from ${w.at} (${w.id}).`);
                },
              }),
              defineTool({
                name: "watch_list",
                description: "List what you are watching, soonest first.",
                input: s.object({}),
                effect: "read",
                idempotent: true,
                run: async (_input, c: { scope: TurnScope }) => {
                  const all = soonest(
                    (await store.all()).filter((w) => has(w, c.scope)),
                  );
                  return ok(
                    all,
                    all.length
                      ? all.map((w) => `${w.id} ${w.at}: ${w.about}`).join("\n")
                      : "Nothing watched.",
                  );
                },
              }),
              defineTool({
                name: "watch_cancel",
                description: "Stop watching, by its id.",
                input: s.object({ id: s.string() }),
                effect: "write",
                idempotent: true,
                leeway: "narrows",
                run: async (input, c: { scope: TurnScope }) => {
                  const w = (await store.all()).find((x) => x.id === input.id);
                  if (w && !has(w, c.scope))
                    return fail("not_found", `no watch ${input.id}`);
                  await me.cancel(input.id);
                  return ok({ id: input.id }, "Cancelled.");
                },
              }),
            ],
            scope,
          },
        ],
        start: () => me.start(),
        async close() {
          me.close();
        },
      };
    },
  };
}
