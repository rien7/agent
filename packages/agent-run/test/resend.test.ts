/** A turn that outgrew the context, sent again in a new session (`resendOverflow`). */
import { describe, expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore,
  inboxSource,
  type Stream,
} from "@rien7/agent-inbox";
import {
  createRun,
  memoryRunStore,
  type RunEngine,
  type RunEvent,
  type RunOptions,
  resendOverflow,
  retryTransient,
  type TurnEnd,
} from "../src/index.ts";
import { scriptedDriver } from "../src/testing.ts";

const until = async (
  cond: () => boolean | Promise<boolean>,
  what: string,
  ms = 2_000,
) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 3));
  }
};
const S1: Stream = {
  id: "s1",
  kind: "chat",
  members: [
    { id: "p", kind: "person" },
    { id: "a", kind: "agent" },
  ],
  bindings: [],
};
const TOO_LARGE = {
  kind: "turn_ended",
  outcome: "failed",
  failure: "input_too_large",
  reason: "prompt is too long",
} as const;

async function setup(
  over: Partial<RunOptions> & { renew?: RunEngine["renew"] | null } = {},
) {
  const { renew, ...options } = over;
  const inbox = createInbox({ store: createMemoryStore() });
  await inbox.saveStream(S1);
  const driver = scriptedDriver();
  const did: string[] = [];
  const sends: { id: string; text: string }[] = [];
  const events: RunEvent[] = [];
  const store = memoryRunStore();
  const boot = () => {
    const run = createRun({
      reader: "a",
      conversation: "c",
      inbox,
      driver,
      source: inboxSource({
        inbox,
        reader: () => "a",
        focus: () => run.focus(),
        inline: () => ["s1"],
      }),
      engine: {
        send: async (_c, m) => {
          did.push(`send ${m.id}`);
          sends.push({ id: m.id, text: m.text });
        },
        idle: async (_c, e) => did.push(e.kind),
        ...(renew === null
          ? {}
          : {
              renew:
                renew ??
                (async (_c: string, id: string) => {
                  did.push(`renew ${id}`);
                  return { ok: true as const };
                }),
            }),
      },
      store,
      wake: { quietMs: 5, maxWaitMs: 20 },
      noticeMs: 5,
      tickMs: 0,
      chat: "s1",
      ...options,
    });
    run.on((e) => events.push(e));
    return run;
  };
  const run = boot();
  await run.start();
  const say = (text: string) =>
    inbox.append("s1", { author: "p", body: { text } }, { basis: null });
  const ends = () =>
    events.flatMap((e) => (e.kind === "turn_ended" ? [e] : []));
  await say("one");
  await until(() => run.current()?.state === "active", "active");
  return { inbox, driver, did, sends, events, store, run, boot, say, ends };
}
type Rig = Awaited<ReturnType<typeof setup>>;
const again = (r: Rig, n: number) =>
  until(
    () => r.sends.length === n && r.run.current()?.state === "active",
    `send ${n}`,
  );

describe("resendOverflow", () => {
  const end = (over: Partial<TurnEnd>, renewed?: number): TurnEnd => ({
    turn: {
      id: "t",
      focus: [],
      reason: "person",
      attempt: 1,
      startedAt: 0,
      state: "active",
      ...(renewed === undefined ? {} : { renewed }),
    },
    outcome: "failed",
    failure: "input_too_large",
    posted: [],
    posts: [],
    unanswered: [],
    ms: 1,
    ...over,
  });

  test("once per turn, for this failure alone, whatever the attempt", () => {
    const p = resendOverflow();
    expect(p(end({}))).toEqual({ resend: true, renew: true });
    expect(p(end({}, 1))).toBeNull();
    expect(p(end({ failure: "rate_limited" }))).toBeNull();
    expect(p(end({ outcome: "aborted" }))).toBeNull();
    const none = end({});
    delete none.failure;
    expect(p(none)).toBeNull();
    expect(resendOverflow({ times: 2 })(end({}, 1))).not.toBeNull();
    expect(resendOverflow({ failures: ["x"] })(end({}))).toBeNull();
    expect(retryTransient()(end({}))).toBeNull();
  });
});

describe("a turn that outgrew the context", () => {
  test("goes again at once in a new session, with its id; a second time it fails", async () => {
    const r = await setup();
    const id = r.run.current()?.id ?? "";
    r.driver.emit(TOO_LARGE);
    await again(r, 2);
    // The session that was just opened is not settled.
    expect(r.did).toEqual([`send ${id}`, `renew ${id}`, `send ${id}`]);
    expect(r.run.current()).toMatchObject({ id, attempt: 2, renewed: 1 });
    expect(r.ends()[0]).toMatchObject({
      next: { resend: true, renew: true },
      end: { reason: "prompt is too long" },
    });
    r.driver.emit(TOO_LARGE);
    await until(() => r.ends().length === 2, "ended");
    expect(r.ends()[1]).toMatchObject({
      next: null,
      end: { outcome: "failed", failure: "input_too_large" },
    });
    expect(r.did.slice(3)).toEqual(["turn_end"]);
    // The next turn has its own.
    await r.say("two");
    await again(r, 3);
    expect(r.run.current()?.renewed).toBeUndefined();
    r.driver.emit(TOO_LARGE);
    await again(r, 4);
    await r.run.close();
  });

  test("refused, it is not sent again: the record says why, and the session is settled as always", async () => {
    for (const [renew, why] of [
      [
        async () => ({ ok: false as const, reason: "the input is too large" }),
        "prompt is too long (not sent again: the input is too large)",
      ],
      [
        async () => {
          throw new Error("disk full");
        },
        "prompt is too long (not sent again: disk full)",
      ],
      [
        null,
        "prompt is too long (not sent again: the engine cannot move a turn to a new session)",
      ],
    ] as const) {
      const r = await setup({ renew });
      r.driver.emit(TOO_LARGE);
      await until(() => r.ends().length === 1, "ended");
      expect(r.ends()[0]?.next).toBeNull();
      expect(r.ends()[0]?.end.reason).toBe(why);
      // One that broke off may have replaced the session, so it counts.
      expect(r.ends()[0]?.end.turn.renewed).toBe(
        why.includes("disk full") ? 1 : undefined,
      );
      expect(r.did.slice(1)).toEqual(["turn_end"]);
      expect((await r.store.get())?.next).toBeUndefined();
      await r.run.close();
    }
  });

  test("refused, the policies after it are asked", async () => {
    const r = await setup({
      renew: async () => ({ ok: false, reason: "no" }),
      policies: [
        resendOverflow(),
        (e) => (e.turn.note ? null : { note: `failed: ${e.reason}` }),
      ],
    });
    r.driver.emit(TOO_LARGE);
    await again(r, 2);
    expect(r.sends[1]?.text).toContain(
      "failed: prompt is too long (not sent again: no)",
    );
    await r.run.close();
  });

  test("one the runtime began has no text to send, and its session stays", async () => {
    const r = await setup({ policies: [resendOverflow()] });
    r.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(
      () => r.run.current() === null && r.ends().length === 1,
      "idle",
    );
    r.driver.emit({ kind: "runtime_turn" });
    await until(() => r.run.current()?.native === true, "its own");
    r.driver.emit(TOO_LARGE);
    await until(() => r.ends().length === 2, "ended");
    expect(r.ends()[1]?.next).toBeNull();
    expect(r.did.some((x) => x.startsWith("renew"))).toBe(false);
    await r.run.close();
  });

  test("what was steered in is steered into the new session, also after a restart", async () => {
    for (const restart of [false, true]) {
      const r = await setup();
      await r.say("two");
      await until(() => r.driver.steered.length === 1, "steered");
      await until(
        async () => (await r.inbox.cursor("a", "s1")).seen === 2,
        "read",
      );
      await until(
        async () => (await r.store.get())?.turn?.steered !== undefined,
        "stored",
      );
      let run = r.run;
      if (restart) {
        await r.run.close();
        run = r.boot();
        await run.start();
        await until(
          () => r.sends.length === 2 && run.current()?.state === "active",
          "recovered",
        );
        // Its session has it still.
        expect(r.driver.steered).toHaveLength(1);
      }
      const n = r.sends.length;
      r.driver.emit(TOO_LARGE);
      await until(() => r.sends.length === n + 1, "sent again");
      await until(() => r.driver.steered.length === 2, "steered again");
      expect(r.sends.at(-1)?.id).toBe(r.sends[0]?.id ?? "");
      expect(r.ends().at(-1)?.end.turn.read).toEqual([
        { stream: "s1", from: 1, to: 1 },
      ]);
      expect(r.driver.steered[1]).toContain("two");
      expect(r.driver.steered[1]).not.toContain("one");
      await until(
        async () => (await r.inbox.cursor("a", "s1")).seen === 2,
        "read again",
      );
      await until(
        () => run.current()?.read?.[0]?.to === 2,
        "the turn's own again",
      );
      expect(run.current()?.read).toEqual([{ stream: "s1", from: 1, to: 2 }]);
      expect(run.current()?.steered).toEqual([
        { stream: "s1", from: 2, to: 2 },
      ]);
      await run.close();
    }
  });

  test("a steer lost after a restart leaves those of before it", async () => {
    const r = await setup();
    await r.say("two");
    await until(
      async () => (await r.store.get())?.turn?.steered !== undefined,
      "stored",
    );
    await r.run.close();
    const run = r.boot();
    await run.start();
    await until(() => run.current()?.state === "active", "recovered");
    await r.say("three");
    await until(() => run.current()?.steered?.[0]?.to === 3, "steered");
    r.driver.emit({ kind: "steer_dropped", id: r.driver.steerIds[1] ?? "" });
    await until(() => run.current()?.read?.[0]?.to === 2, "unread again");
    expect(run.current()?.steered).toEqual([{ stream: "s1", from: 2, to: 2 }]);
    await run.close();
  });

  test("a restart while the session is replaced does not make room for another", async () => {
    let stored: unknown;
    const r = await setup({
      renew: async () => {
        stored = structuredClone(await r.store.get());
        return { ok: true };
      },
    });
    r.driver.emit(TOO_LARGE);
    await again(r, 2);
    expect(stored).toMatchObject({ turn: { renewed: 1 } });
    await r.run.close();
  });

  test("a steer the old session never answers does not hold up the new one, which gets its text", async () => {
    const r = await setup({ policies: [resendOverflow()] });
    const steer = r.driver.steer.bind(r.driver);
    r.driver.steer = () => new Promise<boolean>(() => {});
    await r.say("two");
    await new Promise((x) => setTimeout(x, 30));
    r.driver.steer = steer;
    r.driver.emit(TOO_LARGE);
    await again(r, 2);
    expect(r.did.some((d) => d.startsWith("renew"))).toBe(true);
    await until(() => r.driver.steered.length === 1, "steered");
    expect(r.driver.steered[0]).toMatch(/\] two\n/);
    await r.run.close();
  });
});
