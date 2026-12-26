/**
 * Upkeep: a transactional job over the notes.
 *
 *   plan → (executor edits a staged copy, may return a report) → verify → advance
 *
 * `plan` picks the evidence since the checkpoint and the lines to check
 * against their sources. The executor (an LLM session the host runs) edits a
 * staged copy of the notes. `verify` compares the staged copy with the
 * original: the guard must pass (a job may not touch owner lines or delete in
 * bulk), statistics come from the diff rather than from the model, and the
 * optional report confirms lines or marks them unsourced. Only `advance`
 * moves the checkpoint, and it never moves it backwards.
 *
 * Outcomes are three: `applied` (something changed), `nothing` (the job ran
 * and had nothing to change: the evidence is consumed all the same) and
 * `failed` (the evidence stays for the next run).
 *
 * Pure: no IO.
 */

import { estimateTokens, type TokenRates } from "@rien7/agent-context/core";
import { memoryDefaults } from "../defaults.ts";
import type { MemoryBudget } from "./budget.ts";
import { defaultLayout, type Layout } from "./catalog.ts";
import { type GuardPolicy, guard, type Violation } from "./guard.ts";
import type { Finding } from "./health.ts";
import {
  type Attribution,
  type Author,
  type LineMeta,
  lineage,
} from "./lineage.ts";
import { type Occurrence, occurrences, type Snapshot } from "./lines.ts";
import type { LineLinks } from "./links.ts";
import { localTime } from "./time.ts";

export type Trigger = "hint" | "daily" | "before_recycle" | "manual";
export type Outcome = "applied" | "nothing" | "failed";

export interface RunRecord {
  jobId: string;
  at: string;
  outcome: Outcome;
  reason?: string;
}

export interface Checkpoint {
  /** Conversation id → last message sequence number the notes have absorbed. */
  cursors: Record<string, number>;
  runs: Partial<Record<Trigger, RunRecord>>;
  /** Failed runs on one local day (backoff for the daily job). */
  failures: { day: string; count: number } | null;
  /** Set while a job runs; a restart finds it and records the job as failed. */
  running: { jobId: string; trigger: Trigger; startedAt: string } | null;
}

export const emptyCheckpoint: Checkpoint = {
  cursors: {},
  runs: {},
  failures: null,
  running: null,
};

/** One message (or report) the notes may learn from. */
export interface Evidence {
  ref: string;
  conversation: string;
  seq: number;
  author: Author;
  at: string;
  timeZone: string;
  text: string;
}

export interface VerifyItem {
  /** Job-local handle the report uses ("L1"). */
  handle: string;
  lineId: string;
  path: string;
  text: string;
  /** References to check the line against: the write's evidence and links written on the line. */
  sources: string[];
}

export interface Job {
  id: string;
  trigger: Trigger;
  createdAt: string;
  findings: Finding[];
  evidence: Evidence[];
  /** Cursors after this job's evidence; `advance` merges them on success. */
  through: Record<string, number>;
  verify: VerifyItem[];
  /** Unchecked lines left for a later job. */
  deferred: number;
}

export interface UpkeepPolicy {
  /** Token budget for the evidence of one job. */
  evidenceTokens: number;
  /** Lines checked per job. */
  verifyBatch: number;
}

export const defaultUpkeepPolicy: UpkeepPolicy = memoryDefaults.upkeep;

export interface PlanInput {
  id: string;
  trigger: Trigger;
  now: Date;
  snapshot: Snapshot;
  meta: ReadonlyMap<string, LineMeta>;
  links?: LineLinks;
  findings: readonly Finding[];
  /** Candidate evidence; anything at or before the checkpoint's cursors is ignored. */
  evidence: readonly Evidence[];
  checkpoint: Checkpoint;
  policy?: UpkeepPolicy;
  rates?: TokenRates;
}

/** A job, or null when there is nothing to do. */
export function plan(input: PlanInput): Job | null {
  const policy = input.policy ?? defaultUpkeepPolicy;

  // Text the system itself wrote is never evidence of what the owner wants.
  const fresh = input.evidence
    .filter(
      (e) =>
        e.author !== "system" &&
        e.seq > (input.checkpoint.cursors[e.conversation] ?? -1),
    )
    .sort(
      (a, b) =>
        a.at.localeCompare(b.at) ||
        a.conversation.localeCompare(b.conversation) ||
        a.seq - b.seq,
    );
  // Stop at the first item that does not fit, so every conversation's prefix is contiguous
  // and the cursors can move to exactly what was read. One item is always taken.
  const evidence: Evidence[] = [];
  let used = 0;
  for (const e of fresh) {
    const cost = estimateTokens(e.text, input.rates);
    if (evidence.length > 0 && used + cost > policy.evidenceTokens) break;
    evidence.push(e);
    used += cost;
  }
  const through: Record<string, number> = {};
  for (const e of evidence)
    through[e.conversation] = Math.max(through[e.conversation] ?? -1, e.seq);

  const occ = occurrences(input.snapshot);
  const unchecked: { meta: LineMeta; o: Occurrence }[] = [];
  for (const [id, list] of occ) {
    const m = input.meta.get(id);
    if (!m || m.author === "owner" || m.verdict !== undefined) continue;
    unchecked.push({ meta: m, o: list[0] as Occurrence });
  }
  unchecked.sort(
    (a, b) =>
      a.meta.origin.at.localeCompare(b.meta.origin.at) ||
      a.meta.lineId.localeCompare(b.meta.lineId),
  );
  const verify = unchecked
    .slice(0, policy.verifyBatch)
    .map(({ meta, o }, i): VerifyItem => {
      const sources = [
        ...(meta.origin.evidence ?? []),
        ...(input.links?.byLine.get(meta.lineId) ?? []).map((r) => r.text),
      ];
      return {
        handle: `L${i + 1}`,
        lineId: meta.lineId,
        path: o.path,
        text: o.line.raw.trim(),
        sources: [...new Set(sources)],
      };
    });

  if (
    evidence.length === 0 &&
    verify.length === 0 &&
    input.findings.length === 0
  )
    return null;
  return {
    id: input.id,
    trigger: input.trigger,
    createdAt: input.now.toISOString(),
    findings: [...input.findings],
    evidence,
    through,
    verify,
    deferred: unchecked.length - verify.length,
  };
}

export interface Report {
  /** Whether the raw report parsed; an invalid report confirms nothing. */
  valid: boolean;
  confirmed: string[];
  unsourced: string[];
  /** Repeated corrections the executor noticed, with the evidence that shows them. */
  corrections: { topic: string; evidence: string[] }[];
}

const emptyReport: Report = {
  valid: false,
  confirmed: [],
  unsourced: [],
  corrections: [],
};

/**
 * Read an executor's report. Accepts an object or text containing one JSON
 * object: `{"confirmed":["L1"],"unsourced":["L2"],"corrections":[{"topic":"…","evidence":["ref"]}]}`.
 * Unknown handles and references are dropped; a line in both lists counts as unsourced.
 */
export function parseReport(raw: unknown, job: Job): Report {
  let value = raw;
  if (typeof raw === "string") {
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start < 0 || end < start) return emptyReport;
    try {
      value = JSON.parse(raw.slice(start, end + 1));
    } catch {
      return emptyReport;
    }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return emptyReport;
  const o = value as Record<string, unknown>;
  const byHandle = new Map(job.verify.map((v) => [v.handle, v.lineId]));
  const handles = (x: unknown) =>
    Array.isArray(x)
      ? [
          ...new Set(
            x
              .filter(
                (h): h is string => typeof h === "string" && byHandle.has(h),
              )
              .map((h) => byHandle.get(h) as string),
          ),
        ]
      : [];
  const unsourced = handles(o.unsourced);
  const confirmed = handles(o.confirmed).filter(
    (id) => !unsourced.includes(id),
  );
  const refs = new Set(job.evidence.map((e) => e.ref));
  const corrections = Array.isArray(o.corrections)
    ? o.corrections.flatMap((c) => {
        if (typeof c !== "object" || c === null) return [];
        const { topic, evidence } = c as Record<string, unknown>;
        if (typeof topic !== "string" || topic.trim() === "") return [];
        const ev = Array.isArray(evidence)
          ? evidence.filter(
              (r): r is string => typeof r === "string" && refs.has(r),
            )
          : [];
        return [{ topic: topic.trim(), evidence: [...new Set(ev)] }];
      })
    : [];
  return { valid: true, confirmed, unsourced, corrections };
}

export interface Stats {
  added: number;
  edited: number;
  removed: number;
  confirmed: number;
  unsourced: number;
}

export interface Verdict {
  outcome: Outcome;
  violations: Violation[];
  /** Problems the job left that do not fail it (the entry note still over budget, say). */
  warnings: Finding[];
  stats: Stats;
  /** Metadata for the staged copy; persist it only when the push succeeds. */
  meta: Map<string, LineMeta>;
  retired: LineMeta[];
  report: Report;
}

export interface VerifyInput {
  job: Job;
  before: Snapshot;
  after: Snapshot;
  meta: ReadonlyMap<string, LineMeta>;
  /** Attribution of the job's writes; its evidence defaults to the job's evidence. */
  attribution: Attribution;
  report?: unknown;
  now: Date;
  budget?: MemoryBudget;
  guardPolicy?: GuardPolicy;
  layout?: Layout;
  rates?: TokenRates;
}

const noStats: Stats = {
  added: 0,
  edited: 0,
  removed: 0,
  confirmed: 0,
  unsourced: 0,
};

export function verify(input: VerifyInput): Verdict {
  const report =
    input.report === undefined
      ? emptyReport
      : parseReport(input.report, input.job);
  const g = guard({
    before: input.before,
    after: input.after,
    mode: "job",
    meta: input.meta,
    ...(input.guardPolicy ? { policy: input.guardPolicy } : {}),
  });
  if (!g.ok) {
    return {
      outcome: "failed",
      violations: g.violations,
      warnings: [],
      stats: noStats,
      meta: new Map(input.meta),
      retired: [],
      report,
    };
  }

  const attribution: Attribution = {
    ...input.attribution,
    evidence:
      input.attribution.evidence ?? input.job.evidence.map((e) => e.ref),
  };
  const lin = lineage(input.meta, input.before, input.after, attribution);
  const at = input.now.toISOString();
  let confirmed = 0;
  let unsourced = 0;
  for (const id of report.confirmed) {
    const m = lin.meta.get(id);
    if (!m) continue;
    lin.meta.set(id, { ...m, confirmedAt: at, verdict: "verified" });
    confirmed++;
  }
  for (const id of report.unsourced) {
    const m = lin.meta.get(id);
    if (!m) continue;
    lin.meta.set(id, { ...m, verdict: "unsourced" });
    unsourced++;
  }

  const derived = new Set<string>();
  let added = 0;
  let edited = 0;
  for (const id of lin.added) {
    const from = lin.meta.get(id)?.derivedFrom;
    if (from && from.length > 0) {
      edited++;
      for (const d of from) derived.add(d);
    } else added++;
  }
  const removed = lin.retired.filter((m) => !derived.has(m.lineId)).length;

  const warnings: Finding[] = [];
  const entry = (input.layout ?? defaultLayout).entry;
  const entryText = input.after.get(entry);
  if (input.budget && entryText !== undefined) {
    const tokens = estimateTokens(entryText, input.rates);
    if (tokens > input.budget.entry) {
      warnings.push({
        kind: "entry_over_budget",
        key: "entry_over_budget",
        weight: 100,
        tokens,
        budget: input.budget.entry,
      });
    }
  }

  const filesChanged =
    input.before.size !== input.after.size ||
    [...input.after].some(([p, t]) => input.before.get(p) !== t);
  const outcome: Outcome =
    filesChanged || confirmed > 0 || unsourced > 0 ? "applied" : "nothing";
  return {
    outcome,
    violations: [],
    warnings,
    stats: { added, edited, removed, confirmed, unsourced },
    meta: lin.meta,
    retired: lin.retired,
    report,
  };
}

/** Mark a job as running (so a restart can tell it was interrupted). */
export function begin(cp: Checkpoint, job: Job): Checkpoint {
  return {
    ...cp,
    running: { jobId: job.id, trigger: job.trigger, startedAt: job.createdAt },
  };
}

/**
 * Record a finished job. `applied` and `nothing` merge the job's cursors
 * (never moving one backwards); `failed` keeps them and counts the failure
 * against the local day.
 */
export function advance(
  cp: Checkpoint,
  job: Pick<Job, "id" | "trigger" | "through">,
  outcome: Outcome,
  now: Date,
  timeZone: string,
  reason?: string,
): Checkpoint {
  const record: RunRecord = {
    jobId: job.id,
    at: now.toISOString(),
    outcome,
    ...(reason ? { reason } : {}),
  };
  const runs = { ...cp.runs, [job.trigger]: record };
  if (outcome === "failed") {
    const day = localTime(now, timeZone).day;
    const count = cp.failures?.day === day ? cp.failures.count + 1 : 1;
    return { ...cp, runs, failures: { day, count }, running: null };
  }
  const cursors = { ...cp.cursors };
  for (const [conversation, seq] of Object.entries(job.through)) {
    cursors[conversation] = Math.max(cursors[conversation] ?? -1, seq);
  }
  return { ...cp, cursors, runs, running: null };
}

/** After a restart: a job still marked running was interrupted; record it as failed. */
export function recover(
  cp: Checkpoint,
  now: Date,
  timeZone: string,
): Checkpoint {
  if (!cp.running) return cp;
  return advance(
    cp,
    { id: cp.running.jobId, trigger: cp.running.trigger, through: {} },
    "failed",
    now,
    timeZone,
    "interrupted",
  );
}
