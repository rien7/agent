/**
 * The runs an agent has beside its main one (`AgentOptions.runs`): which are
 * open, and when each opens and closes.
 *
 * - A run opens when something comes for it, and closes once it had nothing to
 *   do for `idleMs`. One thing is done with a run at a time; what comes while
 *   it closes opens it again.
 * - At most `max` are open. For another, the one that was idle the longest is
 *   closed; when none is idle it waits, and what came for it stays unread.
 * - One that cannot be opened is tried again, later each time.
 *
 * What a run is and how it is opened is given (`open`). Not exported by the
 * package.
 */

import type { RunActivity } from "@rien7/agent-run";
import type { PartsActivity, RunLife, RunState } from "./activity.ts";

/** The host knows no such run: it is not tried again before something new comes for it. */
export class UnknownRun extends Error {
  constructor(run: string) {
    super(`there is no run ${run}`);
    this.name = "UnknownRun";
  }
}

export interface OpenedRun {
  conversation: string;
  /** Its runtime cannot be limited to the tools of its own the run is to have. */
  unlimited: boolean;
  activity(): RunActivity & Pick<PartsActivity, "calls">;
  /** Something goes on that `activity` does not say: a call a person allowed, say. */
  busy(): boolean;
  /** Decide again whether to wake. */
  poke(): void;
  /** Begin no turn, until said otherwise. */
  pause(paused: boolean): void;
  /** What it may have as the host says now; `changed`: what is no longer among it is refused from here on. */
  asked(): Promise<"same" | "changed" | "gone">;
  close(options?: { forget?: boolean }): Promise<void>;
}

/** Something in the inbox that would wake a run. */
export interface Wanted {
  run: string;
  stream: string;
  seq: number;
}

export interface RunsKeeper<R> {
  /** Look for what came, and open the runs it is for. */
  sweep(): Promise<void>;
  /** Open a run, if it is not. Rejects when it cannot be; `through`: only when there is no such run, or the agent closes. */
  opened(run: string, options?: { through?: boolean }): Promise<R>;
  open(): R[];
  get(run: string): R | null;
  states(): RunState[];
  /** What the host says of its runs is not what it was. */
  changed(): Promise<void>;
  /** Close one for good; `erase` deletes what is kept of it before it can open again. */
  forget(run: string, erase: () => Promise<void>): Promise<void>;
  close(options?: { forget?: boolean }): Promise<void>;
}

/** How long after one began to decide it is looked at again. */
const DECIDES = 50;

type Timer = ReturnType<typeof setTimeout>;

interface Slot<R> {
  run: string;
  state: RunState["state"];
  since: number;
  opened?: R;
  /** When it last did something. */
  last: number;
  fails: number;
  error?: string;
  retryAt?: number;
  timer?: Timer | undefined;
  /** Its opening or closing, while that goes on. */
  under?: Promise<void> | undefined;
  /** It is being looked at whether it can close. */
  resting?: boolean;
  /** What it may have changed, or there is no such run any more: it begins no turn, closes once what it has under way is over, and opens anew if it changed. */
  stale?: "changed" | "gone";
  /** Since when something was found to wait for it to close. */
  waits?: number;
  waiters: Waiter<R>[];
}

interface Waiter<R> {
  through: boolean;
  resolve(r: R): void;
  reject(e: unknown): void;
}

export function keepRuns<R extends OpenedRun>(o: {
  max: number;
  idleMs: number;
  retryMs: number;
  retryMaxMs: number;
  /** How long work beside turns may keep one from closing that is to, while something waits for it. */
  workMs: number;
  /** Look for what came this often, as another process may have written it; 0: never. */
  sweepMs: number;
  now(): number;
  /** What would wake runs now. */
  wanted(): Promise<readonly Wanted[]>;
  /** `heard` is to be called at whatever it does. */
  open(run: string, heard: () => void): Promise<R>;
  tell(run: string, event: RunLife): void;
  report(error: unknown): void;
}): RunsKeeper<R> {
  const slots = new Map<string, Slot<R>>();
  /** What a run left as it is when it closed, or could not be opened for, by stream: none of it opens it again. */
  const left = new Map<string, Map<string, number>>();
  const forgetting = new Set<string>();
  let closed = false;
  let sweeping: Promise<void> | null = null;
  let again = false;
  let tick: Timer | undefined;
  let room: Timer | undefined;

  const later = (ms: number, fn: () => void): Timer => {
    const t = setTimeout(fn, Math.min(Math.max(1, ms), 2 ** 31 - 1));
    (t as { unref?: () => void }).unref?.();
    return t;
  };
  const set = (s: Slot<R>, state: Slot<R>["state"], event: RunLife) => {
    s.state = state;
    s.since = o.now();
    o.tell(s.run, event);
  };
  const settle = (s: Slot<R>, f: (w: Waiter<R>) => boolean) => {
    s.waiters = s.waiters.filter((w) => !f(w));
  };
  const remove = (s: Slot<R>) => {
    clearTimeout(s.timer);
    slots.delete(s.run);
    o.tell(s.run, { kind: "closed" });
  };

  const isIdle = (r: R) => {
    const a = r.activity();
    return (
      !a.turn &&
      !a.next &&
      a.due === undefined &&
      !a.background &&
      a.tasks.length + a.approvals.length + a.calls.length === 0 &&
      !r.busy()
    );
  };

  function want(run: string, waiter?: Waiter<R>) {
    let s = slots.get(run);
    const isNew = !s;
    if (!s) {
      s = {
        run,
        state: "waiting",
        since: o.now(),
        last: o.now(),
        fails: 0,
        waiters: [],
      };
      slots.set(run, s);
    }
    if (waiter) s.waiters.push(waiter);
    // One that waits its turn has it as soon as there is room.
    if (isNew) admit(s, true);
    else if (s.state === "failed" && (waiter || !s.timer)) admit(s, true);
  }

  /** Open it if there is room, else make some. */
  function admit(s: Slot<R>, news = false) {
    if (closed || forgetting.has(s.run)) return;
    clearTimeout(s.timer);
    s.timer = undefined;
    delete s.retryAt;
    const others = [...slots.values()].filter(
      (x) => x !== s && x.state !== "waiting" && x.state !== "failed",
    );
    if (others.length < o.max) return start(s);
    if (news || s.state !== "waiting") set(s, "waiting", { kind: "waiting" });
    const waiting = [...slots.values()].filter((x) => x.state === "waiting");
    const going = others.filter((x) => x.state === "closing" || x.resting);
    if (going.length >= waiting.length) return;
    const [rest] = others
      .filter(
        (x) => x.state === "open" && !x.resting && x.opened && isIdle(x.opened),
      )
      .sort((a, b) => a.last - b.last);
    if (rest) void sleep(rest);
    // One that is only deciding whether to wake may be idle in a moment.
    const now = o.now();
    const soonest = Math.min(
      ...others.map((x) => x.opened?.activity().due ?? Infinity),
    );
    clearTimeout(room);
    room = later(Math.min(o.retryMs, Math.max(DECIDES, soonest - now)), next);
  }

  /** Those that wait, in order. */
  function next() {
    for (const s of [...slots.values()]) if (s.state === "waiting") admit(s);
  }

  function start(s: Slot<R>) {
    set(s, "opening", { kind: "opening" });
    s.under = o
      .open(s.run, () => heard(s))
      .then(
        (r) => {
          s.under = undefined;
          s.opened = r;
          s.fails = 0;
          delete s.error;
          s.last = o.now();
          left.delete(s.run);
          set(s, "open", {
            kind: "open",
            conversation: r.conversation,
            ...(r.unlimited ? { runtimeTools: "unlimited" as const } : {}),
          });
          settle(s, (w) => {
            w.resolve(r);
            return true;
          });
          rest(s, o.idleMs);
        },
        (e) => {
          s.under = undefined;
          failed(s, e);
        },
      );
  }

  function failed(s: Slot<R>, e: unknown) {
    const error = e instanceof Error ? e.message : String(e);
    const unknown = e instanceof UnknownRun;
    s.error = error;
    s.fails++;
    if (!unknown && !closed) {
      const ms = Math.min(o.retryMs * 2 ** (s.fails - 1), o.retryMaxMs);
      s.retryAt = o.now() + ms;
      s.timer = later(ms, () => admit(s, true));
    }
    set(s, "failed", {
      kind: "failed",
      error,
      ...(s.retryAt === undefined ? {} : { retryAt: s.retryAt }),
    });
    settle(s, (w) => {
      if (w.through && !unknown && !closed) return false;
      w.reject(e);
      return true;
    });
    next();
  }

  /** Look again whether it can close, after `ms`; sooner when it is to. */
  function rest(s: Slot<R>, ms: number) {
    if (closed) return;
    clearTimeout(s.timer);
    s.timer = later(s.stale ? Math.min(ms, o.retryMs) : ms, () => {
      if (s.state !== "open" || !s.opened) return;
      if (s.stale) return void leave(s);
      const now = o.now();
      if (!isIdle(s.opened)) {
        const { due } = s.opened.activity();
        return rest(s, Math.max(o.idleMs, (due ?? now) - now));
      }
      if (s.last + o.idleMs > now) return rest(s, s.last + o.idleMs - now);
      void sleep(s);
    });
  }

  /** Close one with nothing to do. */
  async function sleep(s: Slot<R>) {
    if (s.resting) return;
    s.resting = true;
    try {
      const all = await o.wanted();
      if (s.state !== "open" || !s.opened || closed) return;
      if (!isIdle(s.opened)) return rest(s, o.idleMs);
      // What it leaves unread it had seen, and let be.
      left.set(s.run, seqs(all, s.run));
      shut(s);
    } catch (e) {
      o.report(e);
      rest(s, o.idleMs);
    } finally {
      s.resting = false;
    }
  }

  /**
   * What one that is to close has under way. What only waits, a turn that is
   * due or what came in, is for the run that opens after it.
   */
  function under(r: R): "work" | "beside" | null {
    const a = r.activity();
    if (a.turn || a.calls.length > 0 || r.busy()) return "work";
    return a.background || a.tasks.length > 0 ? "beside" : null;
  }

  /** Close one that is to, when what it has under way is over; else look again. */
  async function leave(s: Slot<R>) {
    const r = s.opened;
    if (s.resting || !r) return;
    s.resting = true;
    try {
      if (under(r) === "beside" && s.waits === undefined) {
        const { next } = r.activity();
        if (
          s.stale === "gone" ||
          s.waiters.length > 0 ||
          (next && next.at <= o.now()) ||
          (await o.wanted()).some((w) => w.run === s.run)
        )
          s.waits = o.now();
      }
      if (s.state !== "open" || !s.stale || closed) return;
      const work = under(r);
      const left =
        s.waits === undefined ? o.workMs : s.waits + o.workMs - o.now();
      if (!work || (work === "beside" && left <= 0)) void shut(s);
      else rest(s, work === "beside" ? left : o.retryMs);
    } catch (e) {
      o.report(e);
      rest(s, o.retryMs);
    } finally {
      s.resting = false;
    }
  }

  function shut(s: Slot<R>, options?: { forget?: boolean }): Promise<void> {
    const r = s.opened as R;
    // At once: what comes from here on is not for it any more.
    const over = r.close(options).catch(o.report);
    clearTimeout(s.timer);
    set(s, "closing", { kind: "closing" });
    s.under = over.then(() => {
      s.under = undefined;
      remove(s);
      if (closed) return;
      if (forgetting.has(s.run)) return drop(s);
      for (const w of s.waiters) want(s.run, w);
      if (s.stale === "changed") want(s.run);
      next();
      // Something may have come for it meanwhile.
      void sweep();
    });
    return s.under;
  }

  const drop = (s: Slot<R>) =>
    settle(s, (w) => {
      w.reject(new Error(`run ${s.run} is closed`));
      return true;
    });

  function heard(s: Slot<R>) {
    s.last = o.now();
    if (closed || s.state !== "open") return;
    // After what it does now, here and below: at a turn's end it has still to decide what follows.
    if (s.stale) rest(s, 1);
    if (![...slots.values()].some((x) => x.state === "waiting")) return;
    clearTimeout(room);
    room = later(1, next);
  }

  function sweep(): Promise<void> {
    again = true;
    sweeping ??= (async () => {
      try {
        while (again && !closed) {
          again = false;
          const all = await o.wanted();
          for (const run of new Set(all.map((w) => w.run))) {
            const s = slots.get(run);
            // An open one hears of it by itself.
            if (s && s.state !== "failed") continue;
            const now = seqs(all, run);
            const was = left.get(run);
            if ([...now].every(([st, seq]) => seq <= (was?.get(st) ?? 0)))
              continue;
            left.set(run, now);
            want(run);
          }
        }
      } catch (e) {
        o.report(e);
      } finally {
        sweeping = null;
      }
    })();
    return sweeping;
  }

  const often = () => {
    if (o.sweepMs <= 0 || closed) return;
    tick = later(o.sweepMs, () => {
      void sweep();
      often();
    });
  };
  often();

  /** Once nothing is under way with it. */
  async function still(run: string): Promise<Slot<R> | undefined> {
    for (;;) {
      const s = slots.get(run);
      if (!s?.under) return s;
      await s.under;
    }
  }

  return {
    sweep,
    opened: (run, { through = false } = {}) =>
      new Promise<R>((resolve, reject) => {
        if (closed) return reject(new Error("the agent is closed"));
        const s = slots.get(run);
        if (s?.state === "open" && s.opened && !s.stale)
          return resolve(s.opened);
        if (s?.state === "open" && s.stale === "gone")
          return reject(new UnknownRun(run));
        want(run, { through, resolve, reject });
      }),
    open: () =>
      [...slots.values()].flatMap((s) =>
        s.state === "open" && s.opened ? [s.opened] : [],
      ),
    get: (run) => {
      const s = slots.get(run);
      return s?.state === "open" ? (s.opened ?? null) : null;
    },
    states: () =>
      [...slots.values()].map((s) => {
        const r =
          s.state === "open" || s.state === "closing" ? s.opened : undefined;
        return {
          run: s.run,
          state: s.state,
          since: s.since,
          ...(r ? { conversation: r.conversation } : {}),
          ...(s.error === undefined ? {} : { error: s.error }),
          ...(s.retryAt === undefined ? {} : { retryAt: s.retryAt }),
          ...(r?.unlimited ? { runtimeTools: "unlimited" as const } : {}),
          ...(r ? { activity: r.activity() } : {}),
        };
      }),

    async changed() {
      left.clear();
      await Promise.all(
        [...slots.keys()].map(async (run) => {
          const s = await still(run);
          if (!s || closed) return;
          if (s.state === "failed" || s.state === "waiting") return admit(s);
          const r = s.opened;
          if (s.state !== "open" || !r) return;
          const is = await r.asked().catch((e) => {
            o.report(e);
            return "same" as const;
          });
          if (s.state !== "open") return;
          if (is === "same") {
            // It was to close, and is as it was again.
            if (s.stale) {
              delete s.stale;
              delete s.waits;
              r.pause(false);
              settle(s, (w) => {
                w.resolve(r);
                return true;
              });
              rest(s, o.idleMs);
            }
            return r.poke();
          }
          const idle = isIdle(r);
          r.pause(true);
          s.stale = is;
          if (is === "gone")
            settle(s, (w) => {
              w.reject(new UnknownRun(run));
              return true;
            });
          // What it has under way it ends: what was taken from it is refused already.
          if (under(r)) return rest(s, 1);
          if (idle) delete s.stale;
          await shut(s);
        }),
      );
      await sweep();
    },

    async forget(run, erase) {
      forgetting.add(run);
      try {
        const s = await still(run);
        if (s?.state === "open") await shut(s, { forget: true });
        else if (s) {
          remove(s);
          drop(s);
        }
        await erase();
      } finally {
        forgetting.delete(run);
        left.delete(run);
      }
      if (closed) return;
      // It may have been asked for meanwhile.
      next();
      await sweep();
    },

    async close(options) {
      closed = true;
      clearTimeout(tick);
      clearTimeout(room);
      await Promise.all(
        [...slots.keys()].map(async (run) => {
          const s = await still(run);
          if (!s) return;
          if (s.state === "open") await shut(s, options);
          else remove(s);
          drop(s);
        }),
      );
    },
  };
}

const seqs = (all: readonly Wanted[], run: string) =>
  new Map(all.filter((w) => w.run === run).map((w) => [w.stream, w.seq]));
