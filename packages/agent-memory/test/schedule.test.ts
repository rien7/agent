import { describe, expect, test } from "bun:test";
import {
  type DecideInput,
  decide,
  defaultSchedulePolicy,
  emptyCheckpoint,
  type Finding,
} from "../src/core/index.ts";

const policy = { ...defaultSchedulePolicy, level: "job" as const };
const at = (local: string) => new Date(`${local}+08:00`);
const finding = (key: string): Finding => ({
  kind: "stray_file",
  key,
  weight: 1,
  path: key,
});
const base = (over: Partial<DecideInput> = {}): DecideInput => ({
  event: { kind: "manual" },
  now: at("2026-12-25T03:30:00"),
  checkpoint: emptyCheckpoint,
  busy: false,
  findings: [],
  lastHint: null,
  pending: true,
  entryTokens: 100,
  policy,
  ...over,
});

describe("guards", () => {
  test("running and busy skip", () => {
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
    expect(decide(base({ busy: true }))).toEqual({ skip: "busy" });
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
