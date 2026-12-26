/**
 * Conformance suites. Framework-free: pass your runner's `test`.
 *
 *   kvContract((name, fn) => test(name, fn), () => sqliteKv({ db }));
 *
 * Every kit store passes it (`memoryKv`, `sqliteKv`, `pgKv`, or a host's
 * own): JSON values by key, copies out, `undefined` deletes.
 * `skillStoreContract` for skill stores.
 */

import { SkillConflict, type SkillStore } from "./skills.ts";
import { prefixKv } from "./stores.ts";
import type { KeyValue } from "./types.ts";

type Register = (name: string, fn: () => Promise<void>) => void;

function eq(actual: unknown, expected: unknown, what: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
}

export function kvContract(
  test: Register,
  make: () => KeyValue | Promise<KeyValue>,
) {
  test("a missing key is undefined; JSON values round-trip", async () => {
    const kv = await make();
    eq(await kv.get("nope"), undefined, "missing");
    const v = {
      a: [1, 2.5, "三", { b: null }],
      t: true,
      s: "line\nbreak \u{1F600}",
    };
    await kv.put("x", v);
    eq(await kv.get("x"), v, "object");
    await kv.put("n", null);
    eq(await kv.get("n"), null, "null");
    await kv.put("z", 0);
    eq(await kv.get("z"), 0, "zero");
  });

  test("put replaces; undefined deletes; values come back as copies", async () => {
    const kv = await make();
    await kv.put("k", { n: 1 });
    await kv.put("k", { n: 2 });
    const got = (await kv.get("k")) as { n: number };
    eq(got, { n: 2 }, "replaced");
    got.n = 3;
    eq(await kv.get("k"), { n: 2 }, "a copy");
    await kv.put("k", undefined);
    eq(await kv.get("k"), undefined, "deleted");
  });

  test("prefixes keep stores apart", async () => {
    const kv = await make();
    const a = prefixKv(kv, "a/");
    const b = prefixKv(kv, "b/");
    await a.put("k", "A");
    await b.put("k", "B");
    eq(await a.get("k"), "A", "a");
    eq(await b.get("k"), "B", "b");
    eq(await kv.get("a/k"), "A", "under the prefix");
  });
}

/**
 * For writable skill stores (`kvSkills` over any kv, or a host's own):
 *
 *   skillStoreContract((name, fn) => test(name, fn), () => kvSkills(sqliteKv({ db })));
 */
export function skillStoreContract(
  test: Register,
  make: () => SkillStore | Promise<SkillStore>,
) {
  const skill = (name: string, body = "Do it.") => ({
    name,
    description: `When ${name} is asked for.`,
    body,
  });

  test("skills: put, list, read back, with text and byte files", async () => {
    const store = await make();
    eq(await store.list(), [], "empty");
    eq(await store.read("nope"), null, "missing");
    const bytes = new Uint8Array([0, 1, 2, 250]);
    const m = await store.put({
      ...skill("make-report"),
      files: { "templates/a.md": "# A", "tool.bin": bytes },
    });
    eq(m.name, "make-report", "meta name");
    eq(
      (await store.list()).map((x) => x.name),
      ["make-report"],
      "listed",
    );
    const d = await store.read("make-report");
    eq(d?.body, "Do it.", "body");
    eq(d?.files?.["templates/a.md"], "# A", "text file");
    eq(
      [...((d?.files?.["tool.bin"] as Uint8Array) ?? [])],
      [0, 1, 2, 250],
      "bytes",
    );
    eq(d?.hash, m.hash, "hash");
  });

  test("skills: the hash follows content; base guards edits; remove", async () => {
    const store = await make();
    const a = await store.put(skill("a"));
    const same = await store.put(skill("a"));
    eq(same.hash, a.hash, "same content, same hash");
    const b = await store.put(skill("a", "Do it better."), { base: a.hash });
    if (b.hash === a.hash) throw new Error("the hash did not change");
    let conflict = false;
    try {
      await store.put(skill("a", "stale"), { base: a.hash });
    } catch (e) {
      conflict = e instanceof SkillConflict;
    }
    if (!conflict) throw new Error("a stale base was taken");
    let exists = false;
    try {
      await store.put(skill("a"), { base: null });
    } catch (e) {
      exists = e instanceof SkillConflict;
    }
    if (!exists) throw new Error("base null took an existing skill");
    await store.put(skill("b"));
    await store.remove("a");
    eq(
      (await store.list()).map((x) => x.name),
      ["b"],
      "removed",
    );
    eq(await store.read("a"), null, "gone");
  });

  test("skills: a bad skill is refused", async () => {
    const store = await make();
    for (const bad of [
      skill("Not Kebab"),
      { ...skill("x"), description: "" },
      { ...skill("y"), files: { "../escape": "x" } },
    ]) {
      let refused = false;
      try {
        await store.put(bad);
      } catch {
        refused = true;
      }
      if (!refused) throw new Error(`took ${JSON.stringify(bad.name)}`);
    }
    eq(await store.list(), [], "nothing written");
  });
}
