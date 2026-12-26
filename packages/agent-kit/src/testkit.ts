/**
 * Conformance suites. Framework-free: pass your runner's `test`.
 *
 *   kvContract((name, fn) => test(name, fn), () => sqliteKv({ db }));
 *
 * Every kit store passes it (`memoryKv`, `sqliteKv`, `pgKv`, or a host's
 * own): JSON values by key, copies out, `undefined` deletes.
 */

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
