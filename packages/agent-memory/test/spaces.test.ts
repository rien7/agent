import { describe, expect, test } from "bun:test";
import {
  type ContextOptions,
  createContext,
  memoryContextStore,
} from "@rien7/agent-context";
import type { ContextScope } from "@rien7/agent-context/core";
import { scriptedHost } from "@rien7/agent-context/testing";
import { sourceContract } from "@rien7/agent-context/testkit";
import { createMemoryIndex } from "@rien7/agent-index";
import { invoke } from "@rien7/agent-tools";
import {
  type Attribution,
  changesSince,
  changesText,
  edited,
  gave,
  listed,
} from "../src/core/index.ts";
import {
  createMemoryStore,
  type MemorySpace,
  memorySource,
  memorySpaces,
  memoryTools,
  type NamedSpace,
  openMemory,
} from "../src/index.ts";

const by = (id: string): Attribution => ({
  kind: "turn",
  id,
  author: "agent",
  at: "2026-12-25T00:00:00.000Z",
});
const snap = (files: Record<string, string>) => new Map(Object.entries(files));

describe("what a session was given", () => {
  const at = { "notes/a.md": "one\ntwo", "notes/b.md": "b" };
  const read = gave(
    undefined,
    "notes/a.md",
    { version: 1, text: at["notes/a.md"] },
    Object.keys(at),
  );

  test("only notes it read are told line by line; new and gone ones by name", () => {
    expect(changesSince(read, snap(at))).toEqual([]);
    expect(
      changesSince(
        read,
        snap({
          "notes/a.md": "one\nthree",
          "notes/b.md": "other",
          "notes/c.md": "# C\nx",
        }),
      ),
    ).toEqual([
      { key: "notes/a.md", kind: "changed", now: ["three"], was: ["two"] },
      {
        key: "notes/c.md",
        kind: "added",
        title: "C",
        excerpt: "x",
        now: [],
        was: [],
      },
    ]);
    expect(changesSince(read, snap({ "notes/a.md": "one\ntwo" }))).toEqual([
      { key: "notes/b.md", kind: "removed", now: [], was: [] },
    ]);
  });

  test("its own edit is not news; what others wrote before it still is", () => {
    const change = { from: "one", to: "1", all: false };
    const clean = edited(
      read,
      "notes/a.md",
      { ...change, base: 1 },
      { version: 2, text: "1\ntwo" },
    );
    expect(
      changesSince(clean as never, snap({ ...at, "notes/a.md": "1\ntwo" })),
    ).toEqual([]);
    // Version 2 was someone else's: the edit was made on top of it.
    const over = edited(
      read,
      "notes/a.md",
      { ...change, base: 2 },
      { version: 3, text: "1\ntwo\ntheirs" },
    );
    expect(
      changesSince(
        over as never,
        snap({ ...at, "notes/a.md": "1\ntwo\ntheirs" }),
      ),
    ).toMatchObject([{ now: ["theirs"], was: [] }]);
  });

  test("deleting and listing settle what there is", () => {
    const gone = gave(read, "notes/a.md", null, []);
    expect(changesSince(gone, snap({ "notes/b.md": "b" }))).toEqual([]);
    const seen = listed(read, ["notes/a.md", "notes/b.md", "notes/c.md"]);
    expect(changesSince(seen, snap({ ...at, "notes/c.md": "c" }))).toEqual([]);
  });

  test("a new note is its title and first sentence; the title alone where that does not fit", () => {
    const changes = changesSince(
      read,
      snap({
        ...at,
        "notes/c.md": "# Plan\n\n- Leave on **Friday**. Then the rest.\n- More",
        "notes/d.md": "# Bare",
      }),
    );
    expect(changesText(changes, 1_000)).toBe(
      "notes/c.md is new: Plan — Leave on Friday.\nnotes/d.md is new: Bare",
    );
    expect(changesText(changes, 14)).toBe(
      "notes/c.md is new: Plan\nnotes/d.md is new: Bare",
    );
  });

  test("the text says which note each line is of, and never cuts one", () => {
    const changes = changesSince(
      read,
      snap({ "notes/a.md": `one\n${"long ".repeat(200)}`, "notes/c.md": "c" }),
    );
    expect(changesText(changes, 1_000)).toStartWith(
      "notes/a.md was: two\nnotes/a.md now: long long",
    );
    expect(changesText(changes, 60)).toBe(
      "notes/a.md changed: read it again\nnotes/b.md is gone\nnotes/c.md is new: c",
    );
    expect(changesText(changes, 15)).toContain("more notes changed)");
  });
});

/** A session over its own space and one it shares. */
async function rig() {
  const own = openMemory({ store: createMemoryStore() });
  const shared = openMemory({ store: createMemoryStore() });
  await own.write("MEMORY.md", "- mine", by("t0"));
  await shared.write("MEMORY.md", "- goal: ship\n- owner: ann", by("t0"));
  await shared.write("notes/log.md", "# Log\nnothing yet", by("t0"));
  const list: NamedSpace[] = [
    { name: "trip", space: shared, about: "the trip" },
  ];
  const kept = new Map<string, unknown>();
  const store = {
    get: async (k: string) => structuredClone(kept.get(k)),
    put: async (k: string, v: unknown) => void kept.set(k, structuredClone(v)),
  };
  const host = scriptedHost({
    opening: { mode: "append", refresh: "next_compaction" },
    window: 128_000,
  });
  const contexts = memoryContextStore();
  const boot = (extra: Partial<ContextOptions> = {}) => {
    const spaces = memorySpaces({ spaces: () => list, store });
    const engine = createContext({
      host,
      store: contexts,
      sources: [memorySource(own), spaces.source],
      ...extra,
    });
    const tools = memoryTools(own, { spaces });
    const call = async (name: string, input: unknown, id = "me") => {
      const t = tools.find((x) => x.name === `memory_${name}`);
      if (!t) throw new Error(`no ${name}`);
      return (
        await invoke(t as never, input, { scope: { attribution: by(id) } })
      ).result;
    };
    let n = 0;
    const say = async (tag = "m") =>
      (await engine.send("c", { id: `${tag}${++n}`, text: "hi" })).text;
    return { spaces, engine, tools, call, say };
  };
  return { own, shared, list, host, boot };
}
type Boot = ReturnType<Awaited<ReturnType<typeof rig>>["boot"]>;
const openingOf = (r: Awaited<ReturnType<typeof rig>>, i = 0) =>
  JSON.stringify(r.host.opens[i]?.opening);

describe("more spaces", () => {
  test("the tools take a space by name; without one they are on the agent's own", async () => {
    const r = await rig();
    const { call, tools } = r.boot();
    expect(await call("list", { space: "trip" })).toMatchObject({
      value: ["MEMORY.md", "notes/log.md"],
    });
    expect(await call("list", {})).toMatchObject({ value: ["MEMORY.md"] });
    expect(
      await call("read", { key: "MEMORY.md", space: "trip" }),
    ).toMatchObject({ value: { content: "- goal: ship\n- owner: ann" } });
    expect(await call("search", { q: "ann goal" })).toMatchObject({
      value: [],
    });
    expect(
      await call("search", { q: "OWNER: ann", space: "trip" }),
    ).toMatchObject({ value: [{ key: "MEMORY.md" }] });
    expect(
      await call("write", { key: "notes/x.md", content: "x", space: "trip" }),
    ).toMatchObject({ ok: true });
    expect((await r.own.load()).snapshot.has("notes/x.md")).toBe(false);
    expect((await r.shared.load()).snapshot.get("notes/x.md")).toBe("x");
    expect(
      await call("delete", { key: "notes/x.md", space: "trip" }),
    ).toMatchObject({ ok: true });
    expect(await call("read", { key: "MEMORY.md", space: "no" })).toMatchObject(
      {
        error: { code: "not_found", details: { reason: "no_space" } },
      },
    );
    // Spaces come and go; the tools stay as they are.
    const before = JSON.stringify(tools.map((t) => t.input.json()));
    r.list.splice(0);
    expect(await call("list", { space: "trip" })).toMatchObject({
      error: { code: "not_found" },
    });
    expect(JSON.stringify(tools.map((t) => t.input.json()))).toBe(before);
    // Without spaces there is no such field.
    expect(
      JSON.stringify(memoryTools(r.own).map((t) => t.input.json())),
    ).not.toContain('"space"');
  });

  test("an index keeps each space apart", async () => {
    const r = await rig();
    const spaces = memorySpaces({ spaces: () => r.list });
    const search = memoryTools(r.own, {
      spaces,
      index: createMemoryIndex(),
    }).find((t) => t.name === "memory_search");
    const q = async (input: object) =>
      (
        await invoke(search as never, input, {
          scope: { attribution: by("me") },
        })
      ).result;
    expect(await q({ q: "ship", space: "trip" })).toMatchObject({
      value: [{ key: "MEMORY.md", text: "- goal: ship" }],
    });
    expect(await q({ q: "ship" })).toMatchObject({ value: [] });
    expect(await q({ q: "mine" })).toMatchObject({
      value: [{ text: "- mine" }],
    });
  });

  test("the opening lists the spaces, and has no other entry note than the agent's own", async () => {
    const r = await rig();
    await r.boot().say();
    expect(openingOf(r)).toContain("- trip: the trip");
    expect(openingOf(r)).toContain("- mine");
    expect(openingOf(r)).not.toContain("goal: ship");
  });

  test("what someone else changes in a note the session read goes with its next message; its own writes do not", async () => {
    const r = await rig();
    const { call, say } = r.boot();
    await say();
    // Not read yet: nothing to be told.
    await r.shared.write("MEMORY.md", "- goal: ship it\n- owner: ann", by("x"));
    expect(await say()).not.toContain("ship it");
    await call("read", { key: "MEMORY.md", space: "trip" });
    await call("edit", {
      key: "MEMORY.md",
      old: "ann",
      new: "bob",
      space: "trip",
    });
    expect(await say()).toBe("hi");
    await r.shared.write("MEMORY.md", "- goal: wait\n- owner: bob", by("x"));
    const told = await say();
    expect(told).toContain("MEMORY.md was: - goal: ship it");
    expect(told).toContain("MEMORY.md now: - goal: wait");
    expect(told).not.toContain("bob");
    // Once is enough, until it changes again.
    expect(await say()).toBe("hi");
    await r.shared.write("notes/new.md", "# New\nx", by("x"));
    expect(await say()).toContain("notes/new.md is new: New — x");
  });

  test("a note made in a space the session has touched is told, whatever it did there", async () => {
    const at = { key: "notes/plan.md", space: "trip" };
    const none = { key: "MEMORY.md", space: "trip" };
    const ways: Record<string, (b: Boot) => Promise<unknown>> = {
      "a list": (b) => b.call("list", { space: "trip" }),
      "a search": (b) => b.call("search", { q: "nothing", space: "trip" }),
      "a note that is not there": (b) => b.call("read", at),
      "the host's own read of one": (b) => b.spaces.read("trip", at.key),
      "an edit of a note it did not read": (b) =>
        b.call("edit", { ...none, old: "ann", new: "bob" }),
      "an edit that fails": (b) =>
        b.call("edit", { ...none, old: "zed", new: "bob" }),
      "a write that fails": (b) =>
        b.call("write", { ...none, content: "x", version: 9 }),
    };
    for (const [how, touch] of Object.entries(ways)) {
      const r = await rig();
      const b = r.boot();
      await b.say();
      await touch(b);
      expect([how, await b.say()]).toEqual([how, "hi"]);
      await r.shared.write(
        at.key,
        "# Plan\nLeave on Friday. Pack light.\n- the third line",
        by("x"),
      );
      const told = await b.say();
      expect([how, told]).toEqual([
        how,
        expect.stringContaining(
          "notes/plan.md is new: Plan — Leave on Friday.",
        ),
      ]);
      expect(told).not.toContain("Pack light");
      expect(told).not.toContain("third line");
      // Once; and read, it is a note as any other.
      expect(await b.say()).toBe("hi");
      await b.call("read", at);
      await r.shared.write(at.key, "# Plan\nLeave on Monday.", by("x"));
      expect(await b.say()).toContain("notes/plan.md now: Leave on Monday.");
    }
  });

  test("a session that has touched no space is told of none, nor of its own new note", async () => {
    const r = await rig();
    const { call, say } = r.boot();
    await say();
    await r.shared.write("notes/a.md", "# A", by("x"));
    expect(await say()).toBe("hi");
    await call("write", { key: "notes/b.md", content: "# B", space: "trip" });
    expect(await say()).toBe("hi");
  });

  test("it is told again after a compaction and after a restart, and not in a new session", async () => {
    const r = await rig();
    const one = r.boot();
    await one.say();
    await one.call("read", { key: "MEMORY.md", space: "trip" });
    await r.shared.write("MEMORY.md", "- goal: wait\n- owner: ann", by("x"));
    expect(await one.say()).toContain("goal: wait");
    await one.engine.compacted("c");
    expect(await one.say()).toContain("goal: wait");
    // Written while no process ran.
    await r.shared.write("MEMORY.md", "- goal: stop\n- owner: ann", by("x"));
    const two = r.boot();
    expect(await two.say("n")).toContain("goal: stop");
    // A recycle that does not come about leaves the session as it was.
    r.host.failNextOpen("no");
    await two.engine.recycle("c", "switch");
    await r.shared.write("MEMORY.md", "- goal: go\n- owner: ann", by("x"));
    expect(await two.say("n")).toContain("goal: go");
    await two.engine.recycle("c", "switch");
    expect(openingOf(r, 1)).not.toContain("goal:");
    expect(await two.say("n")).toBe("hi");
  });

  test("a note given by a tool of the host's own is followed too", async () => {
    const r = await rig();
    const { spaces, say } = r.boot();
    await say();
    expect(await spaces.read("trip", "notes/log.md")).toEqual({
      content: "# Log\nnothing yet",
      version: 1,
    });
    expect(await spaces.read("trip", "notes/none.md")).toBeNull();
    expect(await spaces.read("no", "MEMORY.md")).toBeNull();
    await r.shared.write("notes/log.md", "# Log\nbegun", by("x"));
    expect(await say()).toContain("notes/log.md now: begun");
  });

  test("a store that fails to keep what was read fails no call", async () => {
    const r = await rig();
    const spaces = memorySpaces({
      spaces: () => r.list,
      store: {
        get: async () => undefined,
        put: async () => {
          throw new Error("disk full");
        },
      },
    });
    const write = memoryTools(r.own, { spaces }).find(
      (t) => t.name === "memory_write",
    );
    const { result } = await invoke(
      write as never,
      { key: "notes/x.md", content: "x", space: "trip" },
      { scope: { attribution: by("me") } },
    );
    expect(result).toMatchObject({ ok: true });
    expect((await r.shared.load()).snapshot.get("notes/x.md")).toBe("x");
  });

  test("large changes are named within the budget, so they recycle nothing", async () => {
    const r = await rig();
    const { call, say, engine } = r.boot();
    await say();
    await call("read", { key: "notes/log.md", space: "trip" });
    await r.shared.write(
      "notes/log.md",
      Array.from({ length: 200 }, (_, i) => `line ${i} of a long log`).join(
        "\n",
      ),
      by("x"),
    );
    expect(await say()).toContain("notes/log.md changed: read it again");
    expect(
      await engine.idle("c", { kind: "turn_end", queued: false }),
    ).toMatchObject({ decision: { action: "none" } });
  });

  test("the agent's own entry note, written by another session, comes as the stable change", async () => {
    const r = await rig();
    const { say } = r.boot();
    await say();
    await r.own.write("MEMORY.md", "- mine\n- from elsewhere", by("x"));
    expect(await say()).toContain("+ - from elsewhere");
  });

  test("watch hears of a change to any of them; the list is the host's to leave out", async () => {
    const r = await rig();
    const { spaces } = r.boot();
    let n = 0;
    const off = spaces.source.watch?.("c", () => n++);
    await r.shared.write("MEMORY.md", "- other", by("x"));
    expect(n).toBe(1);
    off?.();
    await r.shared.write("MEMORY.md", "- another", by("x"));
    expect(n).toBe(1);
    const silent = memorySpaces({ spaces: () => r.list, list: false });
    expect(await silent.source.blocks({ conversation: "c", now: "" })).toEqual(
      [],
    );
  });

  test("watch follows the list: a space added later is heard, one taken off is not", async () => {
    const r = await rig();
    const { spaces, say } = r.boot();
    let n = 0;
    const off = spaces.source.watch?.("c", () => n++);
    const heard = async (space: MemorySpace, text: string) => {
      const before = n;
      await space.write("MEMORY.md", text, by("x"));
      return n - before;
    };
    const late = openMemory({ store: createMemoryStore() });
    r.list.push({ name: "late", space: late });
    await say();
    expect(await heard(late, "- 1")).toBe(1);
    // A change to one of them is enough for the list to be read again.
    const later = openMemory({ store: createMemoryStore() });
    r.list.push({ name: "later", space: later });
    expect(await heard(late, "- 2")).toBe(1);
    expect(await heard(later, "- 1")).toBe(1);
    // Taken off, with no call or turn since.
    r.list.splice(
      r.list.findIndex((s) => s.space === late),
      1,
    );
    expect(await heard(late, "- 3")).toBe(0);
    expect(await heard(later, "- 2")).toBe(1);
    // A list that is wrong for a moment stops nothing.
    r.list.push({ name: "later", space: r.own });
    expect(await heard(later, "- 3")).toBe(1);
    r.list.pop();
    off?.();
    for (const space of [r.shared, late, later])
      expect(await heard(space, "- after")).toBe(0);
  });

  test("a note somebody makes while the session first reads or writes the space is new to it", async () => {
    for (const how of ["read", "write", "delete", "host"]) {
      const r = await rig();
      const store = r.shared.store;
      let armed = false;
      const meanwhile = async () => {
        if (!armed) return;
        armed = false;
        await r.shared.write("notes/new.md", "# News", by("x"));
      };
      // Done as soon as the call has what it asked for.
      const after =
        <A extends unknown[], R>(fn: (...a: A) => Promise<R>) =>
        async (...a: A) => {
          const out = await fn(...a);
          await meanwhile();
          return out;
        };
      const space: MemorySpace = {
        ...r.shared,
        store: { ...store, read: after(store.read) },
        load: after(r.shared.load),
        write: after(r.shared.write),
      };
      r.list[0] = { name: "trip", space };
      const { call, say, spaces } = r.boot();
      await say();
      armed = true;
      const at = { key: "notes/log.md", space: "trip" };
      if (how === "host") await spaces.read("trip", "notes/log.md");
      else await call(how, how === "write" ? { ...at, content: "mine" } : at);
      expect(armed).toBe(false);
      const told = await say();
      expect(told).toContain("notes/new.md is new: News");
      expect(told).not.toContain("MEMORY.md");
      expect(told).not.toContain("log.md");
    }
  });

  test("two of one name are refused", async () => {
    const r = await rig();
    r.list.push({ name: "trip", space: r.own });
    const { spaces } = r.boot();
    expect(() => spaces.names()).toThrow("two spaces are named trip");
  });

  sourceContract(test, async () => {
    const space: MemorySpace = openMemory({ store: createMemoryStore() });
    await space.write("MEMORY.md", "- a", by("t"));
    const spaces = memorySpaces({ spaces: () => [{ name: "s", space }] });
    const scope: ContextScope = {
      conversation: "c",
      now: "2026-12-25T00:00:00.000Z",
      session: "s1",
    };
    await spaces.source.blocks(scope);
    await spaces.read("s", "MEMORY.md");
    await space.write("MEMORY.md", "- b", by("x"));
    return {
      source: spaces.source,
      scopes: [
        scope,
        {
          conversation: "c",
          now: scope.now,
          opening: { reason: "new" as const, warm: false },
        },
      ],
      resolvers: [],
    };
  });
});
