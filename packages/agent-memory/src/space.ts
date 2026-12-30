/**
 * MemorySpace: one agent's memory over any MemoryStore.
 *
 * Every change, whichever way the agent made it (a tool call, a captured
 * file view, an upkeep job), goes through `apply`: the guard decides whether
 * it may land, lineage carries line metadata across it, and the store
 * commits documents and metadata together (atomically when the store has
 * `commit`, otherwise in order with best-effort rollback).
 *
 * Line metadata is one whole, worked out from all the notes, so two writes at
 * once must not both start from the same. Those of one process take turns on
 * the store, through however many of these objects; a store with `revision`
 * refuses what another process overtook, and it is worked out again from what
 * is there now. Neither lets a write land on a version its caller did not
 * see: that stays a conflict.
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
import {
  type Attribution,
  type LineMeta,
  lineage,
  lineMetaOf,
  lineMetaToKeep,
} from "./core/lineage.ts";
import {
  type Line,
  occurrences,
  type Snapshot,
  splitLines,
} from "./core/lines.ts";
import { links } from "./core/links.ts";
import { metaOfPart } from "./core/part.ts";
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
import { inner, seenIn, type Within } from "./within.ts";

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
  /** Versions the caller based its changes on; defaults to those there are when it calls. */
  bases?: ReadonlyMap<string, number>;
  /** Metadata to store for these lines, instead of what lineage computes; the others keep theirs. */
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
  /** It is a part of a space (`narrowSpace`): upkeep and `clear` are not for it. */
  readonly part?: true;
  /** Whether a note may be written here, now. Absent: every one may. */
  writable?(key: string): boolean;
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
  /**
   * Erase the space: every note, its versions, who wrote each line, and the
   * upkeep's state (`MemoryStore.clear`). There is no way back, and the guard
   * is not asked: it is for the host to call, no tool does. What was read
   * before it stays a conflict afterwards, and so does a job under way.
   * Watchers hear of the notes that were there. Absent where the store has
   * no `clear`.
   */
  clear?(attribution: Attribution): Promise<void>;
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

/**
 * What landed while a write waited its turn: each document written since it
 * was asked for, with the version that was there then.
 */
type Overtaken = Map<string, number>;

/** The writes under way on each store, whichever `MemorySpace` they came through. */
const lines = new WeakMap<
  MemoryStore,
  { waiting: Set<Overtaken>; last: Promise<unknown> }
>();

/** What only this file asks of a write. */
interface OwnOptions extends ApplyOptions {
  /** A last word on the metadata of each line: a change of its own, also where no document changes. */
  amend?: (m: LineMeta) => LineMeta;
  /** Every document in `bases` must still be known, changed here or not: gone without a trace, the space was cleared. */
  standing?: boolean;
  /** It is made through a part of the space (`narrowSpace`), which is what the guard is asked about and what the result tells of. */
  within?: Within;
}

/**
 * Runs `fn` once the writes asked for before it are over. Its place is taken
 * in the call itself, before anything is awaited, so the order is that of the
 * calls, and from then on it is told what lands ahead of it.
 */
function inTurn<T>(
  store: MemoryStore,
  fn: (overtaken: Overtaken) => Promise<T>,
): Promise<T> {
  const line = lines.get(store) ?? {
    waiting: new Set<Overtaken>(),
    last: Promise.resolve(),
  };
  lines.set(store, line);
  const overtaken: Overtaken = new Map();
  line.waiting.add(overtaken);
  const run = line.last.then(() => {
    line.waiting.delete(overtaken);
    return fn(overtaken);
  });
  line.last = run.catch(() => undefined);
  return run;
}

/** Tells the writes that wait on `store` which documents were just written, and the versions they had. */
function overtake(
  store: MemoryStore,
  keys: Iterable<string>,
  docs: ReadonlyMap<string, DocInfo>,
): void {
  const waiting = lines.get(store)?.waiting ?? [];
  for (const key of keys)
    for (const w of waiting)
      if (!w.has(key)) w.set(key, docs.get(key)?.version ?? 0);
}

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
  const metaFor = async (snapshot: Snapshot) =>
    lineMetaOf(await loadMetaAll(), snapshot, clock().toISOString());

  /** Not async up to `inTurn`: a write has its place when it is called. */
  const change = async (
    changes: ReadonlyMap<string, string | null>,
    attribution: Attribution,
    options: OwnOptions,
  ): Promise<ApplyResult> => {
    for (const key of changes.keys()) {
      if (!validKey(key))
        return { ok: false, reason: "rejected", detail: `invalid key ${key}` };
    }
    const bases = new Map(options.bases);
    return inTurn(store, async (overtaken) => {
      // The versions there were when this was asked for, not those of the writes it waited for.
      const based = (docs: ReadonlyMap<string, DocInfo>) => {
        for (const key of changes.keys())
          if (!bases.has(key))
            bases.set(key, overtaken.get(key) ?? docs.get(key)?.version ?? 0);
      };
      for (let n = 0; n < memoryDefaults.apply.attempts; n++) {
        const r = await attempt(changes, attribution, options, bases, based);
        if (r) return r;
      }
      return {
        ok: false,
        reason: "rejected",
        detail: "others kept writing to these notes",
      };
    });
  };

  /** Null: another process wrote in between, and it has to be worked out again. */
  const attempt = async (
    changes: ReadonlyMap<string, string | null>,
    attribution: Attribution,
    { amend, ...options }: OwnOptions,
    bases: ReadonlyMap<string, number>,
    based: (docs: ReadonlyMap<string, DocInfo>) => void,
  ): Promise<ApplyResult | null> => {
    // Read first: whatever is written while the rest is read makes it stale.
    const revision = await store.revision?.();
    const { snapshot: before, docs } = await load();
    if (options.standing)
      for (const [key, version] of bases)
        if (version > 0 && !docs.has(key))
          return { ok: false, reason: "conflict", key, current: null };
    based(docs);
    const after = new Map(before);
    for (const [key, content] of changes) {
      if (content === null) after.delete(key);
      else after.set(key, content);
    }
    const changed = [...changes.keys()].filter(
      (k) => before.get(k) !== after.get(k),
    );
    if (changed.length === 0 && !amend)
      return { ok: true, docs: [], added: [], retired: [] };
    // Before the guard: against a version its writer did not see, what it
    // says of the write is not so.
    for (const key of changed) {
      const current = docs.get(key) ?? null;
      if (bases.get(key) !== (current?.version ?? 0))
        return { ok: false, reason: "conflict", key, current };
    }

    const { live: prev, tombstones } = await metaFor(before);
    const { within } = options;
    const seen = {
      before: seenIn(before, within),
      after: seenIn(after, within),
    };
    const g = guard({
      ...seen,
      mode: options.mode ?? memoryDefaults.apply.mode,
      by: attribution.kind,
      // As the part has it: that a line is a person's in a note outside is not its to be told.
      meta: within ? metaOfPart(prev, before, within, () => "") : prev,
      policy: policy.guard,
    });
    if (!g.ok) {
      if (revision !== undefined && (await store.revision?.()) !== revision)
        return null;
      return { ok: false, reason: "guard", violations: g.violations };
    }
    // How many notes there are is not the part's to be told.
    if (
      within &&
      after.size > before.size &&
      after.size > policy.guard.maxFiles
    )
      return {
        ok: false,
        reason: "rejected",
        detail: "there is no room for another note",
      };

    const lin = lineage(
      new Map([...tombstones.map((t) => [t.lineId, t] as const), ...prev]),
      before,
      after,
      attribution,
    );
    const lines = within
      ? linesChanged(seen.before, seen.after)
      : { added: lin.added, retired: lin.retired.map((m) => m.lineId) };
    const live = new Map<string, LineMeta>();
    for (const [id, m] of lin.meta) {
      const { retiredAt: _, ...rest } = options.meta?.get(id) ?? m;
      live.set(id, amend ? amend(rest) : rest);
    }
    const at = clock().toISOString();
    const nextMeta = lineMetaToKeep(
      live,
      [...tombstones, ...lin.retired.map((m) => ({ ...m, retiredAt: at }))],
      policy.maxTombstones,
    );

    const ops: WriteOp[] = changed.map((key) => ({
      key,
      content: after.get(key) ?? null,
      base: bases.get(key) ?? 0,
      attribution,
    }));

    const tell = () => {
      if (changed.length > 0) landed({ keys: changed, attribution });
    };

    if (store.commit && (ops.length > 0 || revision !== undefined)) {
      const r = await store.commit(
        ops,
        nextMeta,
        revision === undefined ? undefined : { revision },
      );
      if (!r.ok) return r.reason === "stale" ? null : r;
      overtake(store, changed, docs);
      if (!store.meta) localMeta = nextMeta;
      tell();
      return {
        ok: true,
        docs: r.docs,
        ...lines,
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
    overtake(store, changed, docs);
    if (store.meta) await store.meta.save(nextMeta);
    else localMeta = nextMeta;
    tell();
    return {
      ok: true,
      docs: done.map((d) => ({
        ...(docs.get(d.op.key) as DocInfo),
        key: d.op.key,
        version: d.version,
      })),
      ...lines,
    };
  };

  const apply: MemorySpace["apply"] = (changes, attribution, options = {}) =>
    change(changes, attribution, options);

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
    ...(store.clear
      ? {
          clear: (attribution: Attribution) =>
            inTurn(store, async () => {
              const docs = new Map((await store.list()).map((d) => [d.key, d]));
              const keys = [...docs.values()]
                .filter((d) => !d.deleted)
                .map((d) => d.key);
              await store.clear?.();
              overtake(store, docs.keys(), docs);
              localMeta = [];
              localState = new Map();
              if (keys.length > 0) landed({ keys, attribution });
            }),
        }
      : {}),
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
              if (before.get(key) === files.get(key)) continue;
              changes.set(key, files.get(key) ?? null);
              // New to the job: one somebody made since is not its to write over.
              if (!bases.has(key)) bases.set(key, 0);
            }
            // Of the verdict, what it found of lines: the rest is worked out
            // from the notes as they are now, which others may have written in.
            const judged = new Set([
              ...verdict.report.confirmed,
              ...verdict.report.unsourced,
            ]);
            const amend = (m: LineMeta): LineMeta => {
              const v = judged.has(m.lineId)
                ? verdict.meta.get(m.lineId)
                : undefined;
              if (!v) return m;
              return {
                ...m,
                ...(v.confirmedAt ? { confirmedAt: v.confirmedAt } : {}),
                ...(v.verdict ? { verdict: v.verdict } : {}),
              };
            };
            const r = await change(
              changes,
              {
                ...attribution,
                evidence:
                  attribution.evidence ?? job.evidence.map((e) => e.ref),
              },
              {
                mode: "job",
                bases,
                standing: true,
                ...(judged.size > 0 ? { amend } : {}),
              },
            );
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
  inner.set(space, {
    apply: (changes, attribution, options, within) =>
      change(changes, attribution, { ...options, within }),
    clock,
    seen: () => true,
    async whole() {
      const all = await load();
      return { ...all, meta: (await metaFor(all.snapshot)).live };
    },
  });
  return space;
}

/** The lines a write brought into the notes and took out of them. */
function linesChanged(before: Snapshot, after: Snapshot) {
  const had = occurrences(before);
  const has = occurrences(after);
  return {
    added: [...has.keys()].filter((id) => !had.has(id)),
    retired: [...had.keys()].filter((id) => !has.has(id)),
  };
}

/** Whether a key belongs in the notes space under a layout (entry note or a note). */
export function inLayout(key: string, layout: Layout = defaultLayout): boolean {
  return key === layout.entry || isNote(key, layout);
}
