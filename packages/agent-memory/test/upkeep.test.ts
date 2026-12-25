import { describe, expect, test } from "bun:test";
import {
  type Attribution,
  advance,
  begin,
  deriveBudget,
  type Evidence,
  emptyCheckpoint,
  lineage,
  lineId,
  parseReport,
  plan,
  recover,
  verify,
} from "../src/core/index.ts";

const now = new Date("2026-12-25T03:10:00Z");
const tz = "Asia/Shanghai";
const turn = (
  id: string,
  author: Attribution["author"] = "agent",
): Attribution => ({
  kind: author === "owner" ? "owner" : "turn",
  id,
  author,
  at: `2026-12-2${id.length}T00:00:00Z`,
  evidence: [`agent:message/${id}`],
});
const ev = (
  conversation: string,
  seq: number,
  text = "一条消息",
  author: Evidence["author"] = "owner",
): Evidence => ({
  ref: `agent:message/${conversation}-${seq}`,
  conversation,
  seq,
  author,
  at: `2026-12-24T00:00:${String(seq).padStart(2, "0")}Z`,
  timeZone: tz,
  text,
});
const facts =
  "- 住在杭州\n- 喜欢跑步\n- 每周三开组会\n- 不吃香菜\n- 周末去爬山";
const snap = new Map([["MEMORY.md", facts]]);
const meta = lineage(new Map(), new Map(), snap, turn("t1")).meta;
const id = (s: string) => lineId(s) as string;

describe("plan", () => {
  test("nothing to do", () => {
    expect(
      plan({
        id: "j",
        trigger: "daily",
        now,
        snapshot: new Map(),
        meta: new Map(),
        findings: [],
        evidence: [],
        checkpoint: emptyCheckpoint,
      }),
    ).toBeNull();
  });

  test("evidence after the cursors, system text excluded, contiguous within the budget", () => {
    const evidence = [
      ev("a", 1),
      ev("a", 2),
      ev("b", 9, "字".repeat(50)),
      ev("a", 3),
      ev("c", 1, "系统写的", "system"),
    ];
    const job = plan({
      id: "j",
      trigger: "daily",
      now,
      snapshot: new Map(),
      meta: new Map(),
      findings: [],
      evidence,
      checkpoint: { ...emptyCheckpoint, cursors: { a: 1 } },
      policy: { evidenceTokens: 20, verifyBatch: 10 },
    });
    // b-9 is newer than a-3 and does not fit: the job stops there, so b's cursor stays put.
    expect(job?.evidence.map((e) => e.ref)).toEqual([
      "agent:message/a-2",
      "agent:message/a-3",
    ]);
    expect(job?.through).toEqual({ a: 3 });
  });

  test("one oversized item is still taken so a job never stalls", () => {
    const job = plan({
      id: "j",
      trigger: "daily",
      now,
      snapshot: new Map(),
      meta: new Map(),
      findings: [],
      evidence: [ev("a", 1, "字".repeat(99))],
      checkpoint: emptyCheckpoint,
      policy: { evidenceTokens: 5, verifyBatch: 1 },
    });
    expect(job?.through).toEqual({ a: 1 });
  });

  test("verification picks unchecked agent lines, oldest first, with job-local handles", () => {
    const owned = lineage(
      meta,
      snap,
      new Map([["MEMORY.md", `${facts}\n- 主人亲手写的`]]),
      turn("o", "owner"),
    ).meta;
    const job = plan({
      id: "j",
      trigger: "daily",
      now,
      snapshot: new Map([["MEMORY.md", `${facts}\n- 主人亲手写的`]]),
      meta: owned,
      findings: [],
      evidence: [],
      checkpoint: emptyCheckpoint,
      policy: { evidenceTokens: 100, verifyBatch: 3 },
    });
    expect(job?.verify.map((v) => v.handle)).toEqual(["L1", "L2", "L3"]);
    expect(job?.verify.every((v) => v.sources[0] === "agent:message/t1")).toBe(
      true,
    );
    expect(job?.verify.some((v) => v.lineId === id("主人亲手写的"))).toBe(
      false,
    );
    expect(job?.deferred).toBe(2);
  });
});

describe("parseReport", () => {
  const job = plan({
    id: "j",
    trigger: "daily",
    now,
    snapshot: snap,
    meta,
    findings: [],
    evidence: [ev("a", 1)],
    checkpoint: emptyCheckpoint,
  });
  if (!job) throw new Error("no job");
  const h = (i: number) => job.verify[i]?.handle as string;
  test("object or text with JSON; unknown handles dropped; unsourced wins", () => {
    const r = parseReport(
      `好的。\n{"confirmed":["${h(0)}","${h(1)}","L99"],"unsourced":["${h(1)}"],"corrections":[{"topic":" 时区 ","evidence":["agent:message/a-1","nope"]},{"topic":""}]}`,
      job,
    );
    expect(r.valid).toBe(true);
    expect(r.confirmed).toEqual([job.verify[0]?.lineId as string]);
    expect(r.unsourced).toEqual([job.verify[1]?.lineId as string]);
    expect(r.corrections).toEqual([
      { topic: "时区", evidence: ["agent:message/a-1"] },
    ]);
  });
  test("garbage is an invalid, empty report", () => {
    expect(parseReport("没有 JSON", job)).toMatchObject({
      valid: false,
      confirmed: [],
    });
    expect(parseReport("{broken", job).valid).toBe(false);
    expect(parseReport([1], job).valid).toBe(false);
  });
});

describe("verify", () => {
  const job = plan({
    id: "j",
    trigger: "daily",
    now,
    snapshot: snap,
    meta,
    findings: [],
    evidence: [ev("a", 1)],
    checkpoint: emptyCheckpoint,
  });
  if (!job) throw new Error("no job");
  const jobAttr: Attribution = {
    kind: "job",
    id: "j",
    author: "system",
    at: now.toISOString(),
  };

  test("statistics come from the diff; the report confirms lines", () => {
    const after = new Map([
      [
        "MEMORY.md",
        "- 住在杭州\n- 喜欢跑步健身\n- 每周三开组会\n- 不吃香菜\n- 周末去爬山\n- 新学到的事",
      ],
    ]);
    const v = verify({
      job,
      before: snap,
      after,
      meta,
      attribution: jobAttr,
      report: { confirmed: ["L1"] },
      now,
    });
    expect(v.outcome).toBe("applied");
    expect(v.stats).toEqual({
      added: 1,
      edited: 1,
      removed: 0,
      confirmed: 1,
      unsourced: 0,
    });
    expect(v.meta.get(id("新学到的事"))?.origin.evidence).toEqual([
      "agent:message/a-1",
    ]);
    expect(v.meta.get(job.verify[0]?.lineId as string)).toMatchObject({
      verdict: "verified",
      confirmedAt: now.toISOString(),
    });
  });

  test("no change and no report: nothing", () => {
    expect(
      verify({
        job,
        before: snap,
        after: snap,
        meta,
        attribution: jobAttr,
        now,
      }).outcome,
    ).toBe("nothing");
  });

  test("the guard fails a job that touches owner lines or deletes in bulk", () => {
    const withOwner = new Map([
      ["MEMORY.md", `${facts}\n- 主人亲手写的一行字`],
    ]);
    const ownerMeta = lineage(meta, snap, withOwner, turn("o", "owner")).meta;
    const v = verify({
      job,
      before: withOwner,
      after: snap,
      meta: ownerMeta,
      attribution: jobAttr,
      now,
      guardPolicy: {
        massDeleteRatio: 0.3,
        massDeleteMinChars: 0,
        extensions: [".md"],
        maxFiles: 10,
        maxFileBytes: 1e6,
        editedThreshold: 0.5,
      },
    });
    expect(v.outcome).toBe("failed");
    expect(v.violations.map((x) => x.kind)).toContain("owner_lines");
    expect(v.stats.added).toBe(0);
  });

  test("an entry note still over budget is a warning, not a failure", () => {
    const v = verify({
      job,
      before: snap,
      after: new Map([["MEMORY.md", `${facts}\n- 再加一条`]]),
      meta,
      attribution: jobAttr,
      now,
      budget: deriveBudget(10),
    });
    expect(v.outcome).toBe("applied");
    expect(v.warnings.map((w) => w.kind)).toEqual(["entry_over_budget"]);
  });
});

describe("checkpoint", () => {
  const job = { id: "j", trigger: "daily" as const, through: { a: 5, b: 2 } };
  test("success merges cursors monotonically", () => {
    const cp = advance(
      { ...emptyCheckpoint, cursors: { a: 9 } },
      job,
      "nothing",
      now,
      tz,
    );
    expect(cp.cursors).toEqual({ a: 9, b: 2 });
    expect(cp.runs.daily).toMatchObject({ jobId: "j", outcome: "nothing" });
  });
  test("failure keeps cursors and counts per local day", () => {
    let cp = advance(emptyCheckpoint, job, "failed", now, tz);
    cp = advance(cp, job, "failed", now, tz);
    expect(cp.cursors).toEqual({});
    expect(cp.failures).toEqual({ day: "2026-12-25", count: 2 });
    cp = advance(cp, job, "failed", new Date("2026-12-25T17:00:00Z"), tz);
    expect(cp.failures).toEqual({ day: "2026-12-26", count: 1 });
  });
  test("a job still running at restart is recorded as interrupted", () => {
    const j = plan({
      id: "j2",
      trigger: "manual",
      now,
      snapshot: snap,
      meta,
      findings: [],
      evidence: [],
      checkpoint: emptyCheckpoint,
    });
    if (!j) throw new Error("no job");
    const cp = recover(begin(emptyCheckpoint, j), now, tz);
    expect(cp.running).toBeNull();
    expect(cp.runs.manual).toMatchObject({
      jobId: "j2",
      outcome: "failed",
      reason: "interrupted",
    });
    expect(recover(emptyCheckpoint, now, tz)).toBe(emptyCheckpoint);
  });
});
