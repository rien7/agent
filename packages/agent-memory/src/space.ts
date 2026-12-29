/**
 * MemorySpace: one agent's memory over any MemoryStore.
 *
 * Every change, whichever way the agent made it (a tool call, a captured
 * file view, an upkeep job), goes through `apply`: the guard decides whether
 * it may land, lineage carries line metadata across it, and the store
 * commits documents and metadata together (atomically when the store has
 * `commit`, otherwise in order with best-effort rollback).
 *
 * No runtime imports: works wherever the store does.
 */

import { type Aliases, estimateTokens } from "@rien7/agent-context/core";
import { deriveBudget, type MemoryBudget } from "./core/budget.ts";
import {
  type Catalog,
  catalog,
  defaultLayout,
  type FileStat,
  isNote,
  type Layout,
} from "./core/catalog.ts";
import {
  defaultGuardPolicy,
  type GuardPolicy,
  guard,
  type Violation,
} from "./core/guard.ts";
import {
  assess,
  defaultHealthPolicy,
  type Finding,
  type HealthPolicy,
} from "./core/health.ts";
import { validKey } from "./core/keys.ts";
import { type Attribution, type LineMeta, lineage } from "./core/lineage.ts";
import { type Line, type Snapshot, splitLines } from "./core/lines.ts";
import { links } from "./core/links.ts";
import {
  advance,
  begin,
  type Checkpoint,
  defaultUpkeepPolicy,
  type Evidence,
  emptyCheckpoint,
  type Job,
  type Outcome,
  plan,
  recover,
  type Trigger,
  type UpkeepPolicy,
  type Verdict,
  verify,
} from "./core/upkeep.ts";
import { memoryDefaults } from "./defaults.ts";
import type { DocInfo, MemoryStore, WriteOp } from "./store/types.ts";

export interface MemoryPolicy {
  layout: Layout;
  guard: GuardPolicy;
  health: HealthPolicy;
  upkeep: UpkeepPolicy;
  budget: MemoryBudget;
  /** Short reference aliases (`m` → `agent:message`). */
  aliases: Aliases;
  /** Time zone for daily counters. */
  timeZone: string;
  /** Tombstones kept for restores and derivation chains. */
  maxTombstones: number;
}

export const defaultMemoryPolicy: MemoryPolicy = {
  layout: defaultLayout,
  guard: defaultGuardPolicy,
  health: defaultHealthPolicy,
  upkeep: defaultUpkeepPolicy,
  budget: deriveBudget(),
  aliases: memoryDefaults.policy.aliases,
  timeZone: memoryDefaults.policy.timeZone,
  maxTombstones: memoryDefaults.policy.maxTombstones,
};

export type ApplyResult =
  | { ok: true; docs: DocInfo[]; added: string[]; retired: string[] }
  | { ok: false; reason: "guard"; violations: Violation[] }
  | { ok: false; reason: "conflict"; key: string; current: DocInfo | null }
  | { ok: false; reason: "rejected"; detail: string };

export interface ApplyOptions {
  /** Default: memoryDefaults.apply.mode. */
  mode?: "turn" | "job";
  /** Versions the caller based its changes on; defaults to the current ones. */
  bases?: ReadonlyMap<string, number>;
  /** Metadata to store instead of what lineage computes (an upkeep verdict's). */
  meta?: ReadonlyMap<string, LineMeta>;
}

export interface Loaded {
  /** Live documents' content. */
  snapshot: Snapshot;
  /** Every document's info, soft-deleted ones included (`deleted: true`). */
  docs: Map<string, DocInfo>;
}

export interface SpaceChange {
  /** The documents written or deleted. */
  keys: readonly string[];
  attribution: Attribution;
}

export interface MemorySpace {
  readonly store: MemoryStore;
  readonly policy: MemoryPolicy;
  /** Current documents: live content plus every document's info. */
  load(signal?: AbortSignal): Promise<Loaded>;
  /** Live line metadata (tombstones excluded). */
  meta(): Promise<Map<string, LineMeta>>;
  apply(
    changes: ReadonlyMap<string, string | null>,
    attribution: Attribution,
    options?: ApplyOptions,
  ): Promise<ApplyResult>;
  write(
    key: string,
    content: string | null,
    attribution: Attribution,
    options?: ApplyOptions,
  ): Promise<ApplyResult>;
  /**
   * Hear of each change once it landed, whoever made it through this object:
   * give one space to all that share it. What another process wrote is seen
   * when the notes are next read. Returns the unsubscribe.
   */
  watch(changed: (change: SpaceChange) => void): () => void;
  blame(key: string): Promise<Array<{ line: Line; meta: LineMeta | null }>>;
  catalog(): Promise<Catalog>;
  findings(options?: { shared?: readonly string[] }): Promise<Finding[]>;
  entryTokens(): Promise<number>;

  checkpoint(): Promise<Checkpoint>;
  /** At startup: a job interrupted by a restart is recorded as failed. */
  recover(): Promise<Checkpoint>;
  plan(input: {
    id: string;
    trigger: Trigger;
    evidence: readonly Evidence[];
    shared?: readonly string[];
  }): Promise<Job | null>;
  /** Open a staged copy for a job; `begin` is recorded. */
  stage(job: Job): Promise<Stage>;
  /** Record a job that failed before it could finish (executor error, timeout). */
  fail(job: Job, reason: string): Promise<Checkpoint>;
}

/** A job's private working copy. Nothing reaches the store before `finish`. */
export interface Stage {
  readonly job: Job;
  readonly before: Snapshot;
  /** The working copy; edit it directly or through `access`. */
  readonly files: Map<string, string>;
  finish(input: {
    attribution: Attribution;
    report?: unknown;
  }): Promise<{ verdict: Verdict; outcome: Outcome; conflict?: string }>;
}

const CHECKPOINT = "upkeep.checkpoint";

export function openMemory(deps: {
  store: MemoryStore;
  policy?: Partial<MemoryPolicy>;
  clock?: () => Date;
}): MemorySpace {
  const { store } = deps;
  const policy: MemoryPolicy = { ...defaultMemoryPolicy, ...deps.policy };
  const clock = deps.clock ?? (() => new Date());
  let localMeta: LineMeta[] = [];
  let localState = new Map<string, unknown>();
  const watchers = new Set<(change: SpaceChange) => void>();
  const landed = (change: SpaceChange) => {
    for (const w of [...watchers])
      try {
        w(change);
      } catch {
        // A listener does not change what happened.
      }
  };

  const loadMetaAll = async (): Promise<LineMeta[]> =>
    store.meta ? store.meta.load() : structuredClone(localMeta);

  const load = async (signal?: AbortSignal): Promise<Loaded> => {
    const docs = new Map<string, DocInfo>();
    const snapshot = new Map<string, string>();
    for (const info of await store.list(signal)) {
      docs.set(info.key, info);
      if (info.deleted) continue;
      const doc = await store.read(info.key, signal);
      if (doc && !doc.deleted) snapshot.set(info.key, doc.content);
    }
    return { snapshot, docs };
  };

  /** Live metadata, filling lines nobody attributed yet (data written before the memory had metadata). */
  const metaFor = async (
    snapshot: Snapshot,
  ): Promise<{ live: Map<string, LineMeta>; tombstones: LineMeta[] }> => {
    const all = await loadMetaAll();
    const live = new Map<string, LineMeta>();
    const tombstones: LineMeta[] = [];
    for (const m of all) (m.retiredAt ? tombstones : []).push(m);
    const byId = new Map(all.map((m) => [m.lineId, m]));
    const unknown: Attribution = {
      kind: "system",
      id: "unattributed",
      author: "system",
      at: clock().toISOString(),
    };
    for (const text of snapshot.values()) {
      for (const line of splitLines(text)) {
        if (line.id === null || live.has(line.id)) continue;
        const m = byId.get(line.id);
        if (m && !m.retiredAt) live.set(line.id, m);
        else
          live.set(line.id, {
            lineId: line.id,
            origin: unknown,
            author: "system",
            anchors: [],
          });
      }
    }
    return { live, tombstones };
  };

  const persistable = (
    live: ReadonlyMap<string, LineMeta>,
    tombstones: readonly LineMeta[],
  ): LineMeta[] => {
    const kept = tombstones
      .filter((t) => !live.has(t.lineId))
      .sort((a, b) => (b.retiredAt ?? "").localeCompare(a.retiredAt ?? ""))
      .slice(0, policy.maxTombstones);
    return [...live.values(), ...kept];
  };

  const apply: MemorySpace["apply"] = async (
    changes,
    attribution,
    options = {},
  ) => {
    for (const key of changes.keys()) {
      if (!validKey(key))
        return { ok: false, reason: "rejected", detail: `invalid key ${key}` };
    }
    const { snapshot: before, docs } = await load();
    const after = new Map(before);
    for (const [key, content] of changes) {
      if (content === null) after.delete(key);
      else after.set(key, content);
    }
    const changed = [...changes.keys()].filter(
      (k) => before.get(k) !== after.get(k),
    );
    if (changed.length === 0)
      return { ok: true, docs: [], added: [], retired: [] };

    const { live: prev, tombstones } = await metaFor(before);
    const g = guard({
      before,
      after,
      mode: options.mode ?? memoryDefaults.apply.mode,
      by: attribution.kind,
      meta: prev,
      policy: policy.guard,
    });
    if (!g.ok) return { ok: false, reason: "guard", violations: g.violations };

    const lin = lineage(
      new Map([...tombstones.map((t) => [t.lineId, t] as const), ...prev]),
      before,
      after,
      attribution,
    );
    const live = new Map<string, LineMeta>();
    for (const [id, m] of options.meta ?? lin.meta) {
      const { retiredAt: _, ...rest } = m;
      live.set(id, rest);
    }
    const at = clock().toISOString();
    const nextMeta = persistable(live, [
      ...tombstones,
      ...lin.retired.map((m) => ({ ...m, retiredAt: at })),
    ]);

    const ops: WriteOp[] = changed.map((key) => ({
      key,
      content: after.get(key) ?? null,
      base: options.bases?.get(key) ?? docs.get(key)?.version ?? 0,
      attribution,
    }));

    if (store.commit) {
      const r = await store.commit(ops, nextMeta);
      if (!r.ok) return r;
      if (!store.meta) localMeta = nextMeta;
      landed({ keys: changed, attribution });
      return {
        ok: true,
        docs: r.docs,
        added: lin.added,
        retired: lin.retired.map((m) => m.lineId),
      };
    }

    const done: { op: WriteOp; version: number }[] = [];
    for (const op of ops) {
      const r = await store.write(op);
      if (r.ok) {
        done.push({ op, version: r.doc.version });
        continue;
      }
      // Undo what landed, newest first, so a failed change leaves no half state behind.
      for (const d of done.reverse()) {
        await store.write({
          key: d.op.key,
          content: before.get(d.op.key) ?? null,
          base: d.version,
          attribution: d.op.attribution,
        });
      }
      return r.reason === "conflict"
        ? { ok: false, reason: "conflict", key: op.key, current: r.current }
        : { ok: false, reason: "rejected", detail: r.detail };
    }
    if (store.meta) await store.meta.save(nextMeta);
    else localMeta = nextMeta;
    landed({ keys: changed, attribution });
    return {
      ok: true,
      docs: done.map((d) => ({
        ...(docs.get(d.op.key) as DocInfo),
        key: d.op.key,
        version: d.version,
      })),
      added: lin.added,
      retired: lin.retired.map((m) => m.lineId),
    };
  };

  const getState = async (name: string) =>
    store.state ? store.state.get(name) : structuredClone(localState.get(name));
  const setState = async (name: string, value: unknown) => {
    if (store.state) await store.state.set(name, value);
    else localState = new Map(localState).set(name, structuredClone(value));
  };
  const checkpoint = async (): Promise<Checkpoint> =>
    ((await getState(CHECKPOINT)) as Checkpoint | undefined) ?? emptyCheckpoint;

  const statsOf = (docs: Map<string, DocInfo>): FileStat[] =>
    [...docs.values()]
      .filter((d) => !d.deleted)
      .map((d) => ({ path: d.key, modifiedAt: d.updatedAt }));

  const findings: MemorySpace["findings"] = async (options = {}) => {
    const { snapshot, docs } = await load();
    const { live } = await metaFor(snapshot);
    return assess({
      snapshot,
      stats: statsOf(docs),
      meta: live,
      budget: policy.budget,
      now: clock(),
      layout: policy.layout,
      policy: policy.health,
      ...(options.shared ? { shared: options.shared } : {}),
    });
  };

  const space: MemorySpace = {
    store,
    policy,
    load,
    async meta() {
      return (await metaFor((await load()).snapshot)).live;
    },
    apply,
    write: (key, content, attribution, options) =>
      apply(new Map([[key, content]]), attribution, options),
    watch(changed) {
      // Of its own, so that the same function twice is two.
      const w = (change: SpaceChange) => changed(change);
      watchers.add(w);
      return () => void watchers.delete(w);
    },
    async blame(key) {
      const { snapshot } = await load();
      const { live } = await metaFor(snapshot);
      return splitLines(snapshot.get(key) ?? "").map((line) => ({
        line,
        meta: line.id ? (live.get(line.id) ?? null) : null,
      }));
    },
    async catalog() {
      const { snapshot, docs } = await load();
      return catalog(snapshot, statsOf(docs), policy.layout);
    },
    findings,
    async entryTokens() {
      const { snapshot } = await load();
      return estimateTokens(snapshot.get(policy.layout.entry) ?? "");
    },
    checkpoint,
    async recover() {
      const cp = recover(await checkpoint(), clock(), policy.timeZone);
      await setState(CHECKPOINT, cp);
      return cp;
    },
    async plan({ id, trigger, evidence, shared }) {
      const { snapshot } = await load();
      const { live } = await metaFor(snapshot);
      return plan({
        id,
        trigger,
        now: clock(),
        snapshot,
        meta: live,
        links: links(snapshot, policy.aliases),
        findings: await findings(shared ? { shared } : {}),
        evidence,
        checkpoint: await checkpoint(),
        policy: policy.upkeep,
      });
    },
    async stage(job) {
      await setState(CHECKPOINT, begin(await checkpoint(), job));
      const { snapshot: before, docs } = await load();
      const bases = new Map([...docs].map(([k, d]) => [k, d.version]));
      const files = new Map(before);
      return {
        job,
        before,
        files,
        async finish({ attribution, report }) {
          const { live } = await metaFor(before);
          const verdict = verify({
            job,
            before,
            after: files,
            meta: live,
            attribution,
            report,
            now: clock(),
            budget: policy.budget,
            guardPolicy: policy.guard,
            layout: policy.layout,
          });
          let outcome = verdict.outcome;
          let conflict: string | undefined;
          if (outcome === "applied") {
            const changes = new Map<string, string | null>();
            for (const key of new Set([...before.keys(), ...files.keys()])) {
              if (before.get(key) !== files.get(key))
                changes.set(key, files.get(key) ?? null);
            }
            const r = await apply(
              changes,
              {
                ...attribution,
                evidence:
                  attribution.evidence ?? job.evidence.map((e) => e.ref),
              },
              {
                mode: "job",
                bases,
                meta: verdict.meta,
              },
            );
            if (r.ok && changes.size === 0 && store.meta) {
              // Only confirmations: no document changed, metadata still moves.
              const { tombstones } = await metaFor(before);
              await store.meta.save(persistable(verdict.meta, tombstones));
            } else if (r.ok && changes.size === 0) {
              localMeta = persistable(verdict.meta, []);
            }
            if (!r.ok) {
              outcome = "failed";
              conflict = r.reason === "conflict" ? r.key : r.reason;
            }
          }
          const cp = advance(
            await checkpoint(),
            job,
            outcome,
            clock(),
            policy.timeZone,
            conflict ? `commit:${conflict}` : undefined,
          );
          await setState(CHECKPOINT, cp);
          return conflict
            ? { verdict, outcome, conflict }
            : { verdict, outcome };
        },
      };
    },
    async fail(job, reason) {
      const cp = advance(
        await checkpoint(),
        job,
        "failed",
        clock(),
        policy.timeZone,
        reason,
      );
      await setState(CHECKPOINT, cp);
      return cp;
    },
  };
  return space;
}

/** Whether a key belongs in the notes space under a layout (entry note or a note). */
export function inLayout(key: string, layout: Layout = defaultLayout): boolean {
  return key === layout.entry || isNote(key, layout);
}
