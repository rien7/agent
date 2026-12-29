/**
 * Skills a person asks for. The host puts `data.skill: { name, args? }` on
 * the person's entry; the turn that is given that entry gets the skill's
 * text with it, with the arguments in place, once.
 *
 * Who asked is read off the entry: only what a person wrote counts, and what
 * somebody else made of it by an edit does not. No tool leads here.
 *
 * What a turn was asked is read from the entries it was given
 * (`TurnScope.read`, so also in a turn that follows it up, and after a
 * restart), and from those it was given just now.
 */

import {
  type Carried,
  hashKey,
  type Inbox,
  InboxError,
  oneLine,
  type ReadSpan,
  type ViewEntry,
} from "@rien7/agent-inbox";
import { maskTokens } from "@rien7/agent-tools";
import { fillSkill, type SkillArgs } from "./skill-args.ts";
import { forPerson, type SkillDoc, type SkillSource } from "./skills.ts";
import { defaultSkillsText, type SkillsText } from "./skills-context.ts";
import type { TurnScope } from "./types.ts";

/** What a host puts on a person's entry, as `data.skill`. */
export interface SkillRequest {
  /** As `Agent.skills()` lists it. */
  name: string;
  args?: SkillArgs;
}

/** A skill a person's entry asks for. */
export interface SkillCall extends SkillRequest {
  /** The entry, and who wrote it. */
  entry: Pick<ViewEntry, "id" | "ref" | "author">;
}

/** The skill an entry asks for; null: none, or it is not a person who does. */
export function skillCallOf(e: ViewEntry): SkillCall | null {
  if (e.author.kind !== "person" || (e.editedBy ?? e.author).kind !== "person")
    return null;
  if (e.retracted || e.kind === "retract") return null;
  const asked = e.data?.skill;
  if (!asked || typeof asked !== "object") return null;
  const { name, args } = asked as Record<string, unknown>;
  if (typeof name !== "string" || !name.trim()) return null;
  return {
    name: name.trim(),
    ...(isArgs(args) ? { args } : {}),
    entry: { id: e.id, ref: e.ref, author: e.author },
  };
}

const isArgs = (a: unknown): a is SkillArgs =>
  typeof a === "string" ||
  (typeof a === "object" &&
    a !== null &&
    !Array.isArray(a) &&
    Object.values(a).every((v) => typeof v === "string"));

/** A skill as it was given for a call: its text has the arguments in it. */
export interface GivenSkill {
  call: SkillCall;
  doc: SkillDoc;
  body: string;
}

export interface SkillUse {
  /** What goes with these unread entries. `turn`: the one given them now, if it surely is. Never throws. */
  carry(
    entries: readonly ViewEntry[],
    turn: string | null,
  ): Promise<readonly Carried[]>;
  /** The skills people asked for in what this turn was given. Throws when it cannot tell. */
  given(turn: TurnScope): Promise<readonly GivenSkill[]>;
}

type Outcome = GivenSkill | { call: SkillCall; why: string };

/** Calls whose skill is kept as it was given. */
const KEPT = 100;
/** Entries read back at once. */
const PAGE = 200;

/** A live skill's text could not be had: it holds a turn to nothing, so the turn goes on without it. */
class NotMade extends Error {}

export function skillUse(o: {
  skills: SkillSource;
  /** Those whose text is made for the person who asks (`SkillSource.live`); a name in `skills` is not looked up here. */
  live?: SkillSource;
  inbox: Pick<Inbox, "earlier">;
  /** `skill_read`'s name, where the agent has it. */
  tool?: string;
  text?: SkillsText;
}): SkillUse {
  const say = o.text ?? defaultSkillsText;
  const kept = new Map<string, Promise<Outcome>>();
  /** Those told as not readable: the turn went on without them. */
  const lost = new Set<string>();
  /** What the running turn was given that its scope may not say yet. */
  let now: { turn: string; calls: Map<string, SkillCall> } | null = null;
  let back: { of: string; calls: Promise<SkillCall[]> } | null = null;

  // With what was asked: an entry can be edited before it is read again.
  const keyOf = (c: SkillCall) =>
    `${c.entry.id}@${hashKey(JSON.stringify([c.name, c.args ?? null]))}`;

  async function read(call: SkillCall): Promise<Outcome> {
    const doc = await o.skills.read(call.name);
    if (!doc) {
      const made = await o.live?.read(call.name, call.args).catch((e) => {
        throw new NotMade(e instanceof Error ? e.message : String(e));
      });
      return made
        ? { call, doc: made, body: made.body }
        : { call, why: say.noSkill };
    }
    if (!forPerson(doc)) return { call, why: say.notForPeople };
    return { call, doc, body: fillSkill(doc.body, call.args, doc.arguments) };
  }

  function resolve(call: SkillCall): Promise<Outcome> {
    const key = keyOf(call);
    const had = kept.get(key);
    if (had) return had;
    const p = read(call);
    kept.set(key, p);
    // What could not be read is tried again the next time.
    p.catch(() => {
      if (kept.get(key) === p) kept.delete(key);
    });
    for (const k of kept.keys()) {
      if (kept.size <= KEPT) break;
      kept.delete(k);
      lost.delete(k);
    }
    for (const k of lost) {
      if (lost.size <= KEPT) break;
      lost.delete(k);
    }
    return p;
  }

  const callsOf = (entries: readonly ViewEntry[]) =>
    entries.map(skillCallOf).filter((c) => c !== null);

  async function span(reader: string, s: ReadSpan): Promise<SkillCall[]> {
    const out: SkillCall[] = [];
    try {
      for (let before = s.to + 1; before > s.from; ) {
        const page = await o.inbox.earlier(reader, s.stream, {
          before,
          limit: Math.min(PAGE, before - s.from),
          maxChars: Number.POSITIVE_INFINITY,
        });
        out.unshift(...callsOf(page.entries));
        if (page.from >= before) break;
        before = page.from;
      }
    } catch (e) {
      // It is not in that stream any more: nothing there is asked of it.
      if (!(e instanceof InboxError)) throw e;
    }
    return out;
  }

  function readBack(turn: TurnScope): Promise<SkillCall[]> {
    if (!turn.read?.length) return Promise.resolve([]);
    const of = JSON.stringify([turn.agent, turn.turn, turn.read]);
    if (back?.of === of) return back.calls;
    const calls = Promise.all(turn.read.map((s) => span(turn.agent, s))).then(
      (x) => x.flat(),
    );
    back = { of, calls };
    calls.catch(() => {
      if (back?.calls === calls) back = null;
    });
    return calls;
  }

  return {
    async carry(entries, turn) {
      const calls = new Map(callsOf(entries).map((c) => [keyOf(c), c]));
      if (calls.size === 0) return [];
      if (turn !== null) {
        if (now?.turn !== turn) now = { turn, calls: new Map() };
        for (const [k, c] of calls) now.calls.set(k, c);
      }
      return Promise.all(
        [...calls].map(async ([key, call]) => {
          const by = oneLine(call.entry.author.name ?? call.entry.author.id);
          const of = {
            name: oneLine(call.name).slice(0, 100),
            by,
            ref: call.entry.ref,
          };
          let got: Outcome;
          try {
            got = await resolve(call);
            lost.delete(key);
          } catch (e) {
            lost.add(key);
            const why = maskTokens(e instanceof Error ? e.message : String(e));
            got = { call, why: say.unread(oneLine(why).slice(0, 200)) };
          }
          return {
            key,
            text:
              "why" in got
                ? say.refused(of, got.why)
                : say.invoked(
                    of,
                    got.body,
                    Object.keys(got.doc.files ?? {}).sort(),
                    o.tool,
                  ),
          };
        }),
      );
    },
    async given(turn) {
      const calls = new Map(
        [
          ...(await readBack(turn)),
          ...(now?.turn === turn.turn ? now.calls.values() : []),
        ].map((c) => [keyOf(c), c]),
      );
      // One that was given and cannot be read now fails this: what it holds the turn to is unknown.
      const got = await Promise.all(
        [...calls].flatMap(([k, c]) =>
          lost.has(k)
            ? []
            : [
                resolve(c).catch((e) => {
                  if (e instanceof NotMade) return null;
                  throw e;
                }),
              ],
        ),
      );
      return got.filter((g): g is GivenSkill => g !== null && "doc" in g);
    },
  };
}

/** Whether a name is one of an `allowed-tools` list: `*` stands for anything, and what follows in brackets is the runtime's to read. */
export function onList(list: readonly string[], name: string): boolean {
  return list.some((entry) => {
    const parts = entry.replace(/\(.*$/s, "").split("*");
    const [first = "", ...rest] = parts;
    if (rest.length === 0) return first === name;
    const last = rest.pop() ?? "";
    if (!name.startsWith(first)) return false;
    let at = first.length;
    for (const p of rest) {
      const i = name.indexOf(p, at);
      if (i < 0) return false;
      at = i + p.length;
    }
    return name.length - last.length >= at && name.endsWith(last);
  });
}
