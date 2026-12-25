import { describe, expect, test } from "bun:test";
import {
  advance,
  type DecideInput,
  decide,
  defaultSchedulePolicy,
  emptyCheckpoint,
  type Finding,
} from "../src/core/index.ts";

const tz = "Asia/Shanghai";
const policy = {
  ...defaultSchedulePolicy,
  level: "job" as const,
  timeZone: tz,
};
const at = (local: string) => new Date(`${local}+08:00`);
const finding = (key: string): Finding => ({
  kind: "stray_file",
  key,
  weight: 1,
  path: key,
});
const base = (over: Partial<DecideInput> = {}): DecideInput => ({
  event: { kind: "tick" },
  now: at("2026-12-25T03:30:00"),
  checkpoint: emptyCheckpoint,
  activity: { lastActiveAt: null, busy: false },
  findings: [],
  lastHint: null,
  pending: true,
  entryTokens: 100,
  policy,
  ...over,
});

describe("daily job", () => {
  test("runs after the local slot when quiet", () => {
    expect(decide(base())).toEqual({ run: "daily" });
  });
  test("waits for the slot", () => {
    expect(decide(base({ now: at("2026-12-25T02:00:00") }))).toEqual({
      skip: "before_slot",
      retryAt: at("2026-12-25T03:00:00"),
    });
  });
  test("catches up a missed slot later the same day, once", () => {
    expect(decide(base({ now: at("2026-12-25T15:00:00") }))).toEqual({
      run: "daily",
    });
    const cp = advance(
      emptyCheckpoint,
      { id: "j", trigger: "daily", through: {} },
      "applied",
      at("2026-12-25T15:00:00"),
      tz,
    );
    expect(
      decide(base({ now: at("2026-12-25T20:00:00"), checkpoint: cp })),
    ).toEqual({ skip: "done_today" });
    expect(
      decide(base({ now: at("2026-12-26T03:05:00"), checkpoint: cp })),
    ).toEqual({ run: "daily" });
  });
  test("waits for quiet after activity", () => {
    const last = at("2026-12-25T03:20:00").getTime();
    expect(
      decide(base({ activity: { lastActiveAt: last, busy: false } })),
    ).toEqual({ skip: "not_quiet", retryAt: new Date(last + 30 * 60_000) });
  });
  test("retries after a gap and stops after too many failures", () => {
    const failedAt = at("2026-12-25T03:25:00");
    let cp = advance(
      emptyCheckpoint,
      { id: "j", trigger: "daily", through: {} },
      "failed",
      failedAt,
      tz,
    );
    expect(decide(base({ checkpoint: cp }))).toEqual({
      skip: "retry_gap",
      retryAt: new Date(failedAt.getTime() + 15 * 60_000),
    });
    expect(
      decide(base({ checkpoint: cp, now: at("2026-12-25T03:45:00") })),
    ).toEqual({ run: "daily" });
    cp = advance(
      cp,
      { id: "j", trigger: "daily", through: {} },
      "failed",
      failedAt,
      tz,
    );
    cp = advance(
      cp,
      { id: "j", trigger: "daily", through: {} },
      "failed",
      failedAt,
      tz,
    );
    expect(
      decide(base({ checkpoint: cp, now: at("2026-12-25T09:00:00") })),
    ).toEqual({ skip: "failing" });
  });
  test("nothing pending, hint level, running and busy all skip", () => {
    expect(decide(base({ pending: false }))).toEqual({
      skip: "nothing_pending",
    });
    expect(decide(base({ policy: { ...policy, level: "hint" } }))).toEqual({
      skip: "level",
    });
    expect(
      decide(
        base({
          checkpoint: {
            ...emptyCheckpoint,
            running: { jobId: "x", trigger: "daily", startedAt: "" },
          },
        }),
      ),
    ).toEqual({ skip: "running" });
    expect(
      decide(
        base({
          activity: { lastActiveAt: null, busy: true },
          event: { kind: "manual" },
        }),
      ),
    ).toEqual({ skip: "busy" });
  });
});

describe("hints", () => {
  const idle = { event: { kind: "idle" } as const };
  const now = at("2026-12-25T12:00:00");
  test("only with findings", () => {
    expect(decide(base({ ...idle, now }))).toEqual({ skip: "healthy" });
    expect(decide(base({ ...idle, now, findings: [finding("a")] }))).toEqual({
      run: "hint",
    });
  });
  test("cooldown, unless new findings or the entry note grew", () => {
    const lastHint = {
      at: now.getTime() - 60_000,
      keys: ["a"],
      entryTokens: 100,
    };
    const f = [finding("a")];
    expect(decide(base({ ...idle, now, findings: f, lastHint }))).toEqual({
      skip: "cooldown",
      retryAt: new Date(lastHint.at + 24 * 3600_000),
    });
    expect(
      decide(base({ ...idle, now, findings: [...f, finding("b")], lastHint })),
    ).toEqual({ run: "hint" });
    expect(
      decide(base({ ...idle, now, findings: f, lastHint, entryTokens: 125 })),
    ).toEqual({ run: "hint" });
    expect(
      decide(
        base({
          ...idle,
          now: new Date(lastHint.at + 24 * 3600_000),
          findings: f,
          lastHint,
        }),
      ),
    ).toEqual({ run: "hint" });
  });
});

describe("other events", () => {
  test("recycle runs only at job level with pending work; manual always runs", () => {
    expect(decide(base({ event: { kind: "recycle" } }))).toEqual({
      run: "before_recycle",
    });
    expect(
      decide(base({ event: { kind: "recycle" }, pending: false })),
    ).toEqual({ skip: "nothing_pending" });
    expect(
      decide(
        base({
          event: { kind: "manual" },
          policy: { ...policy, level: "hint" },
        }),
      ),
    ).toEqual({ run: "manual" });
  });
});
