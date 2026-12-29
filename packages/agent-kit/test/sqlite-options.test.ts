import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqlTransaction } from "@rien7/agent-index";
import { kitDefaults, type SqliteKvOptions, sqliteKv } from "../src/index.ts";
import { kvContract } from "../src/testkit.ts";

const TEXT = "synthetic-text-to-look-for";
function open() {
  const file = join(mkdtempSync(join(tmpdir(), "kit-")), "kv.db");
  const db = new Database(file);
  db.exec("PRAGMA journal_mode = WAL");
  // Off is the default in some builds of SQLite, not in all.
  db.exec("PRAGMA secure_delete = OFF");
  const left = () =>
    [file, `${file}-wal`].filter((f) => readFileSync(f).includes(TEXT)).length;
  return { file, db, left };
}

kvContract(
  (name, fn) => test(`erase and reader: ${name}`, fn),
  () => {
    const { file, db } = open();
    return sqliteKv({
      db,
      erase: true,
      reader: new Database(file, { readonly: true }),
    });
  },
);

describe("erase", () => {
  test("nothing of a deleted value is left in the files, by put or by update; by default it is", async () => {
    for (const erase of [undefined, true]) {
      for (const how of ["put", "update"]) {
        const { db, left } = open();
        const kv = sqliteKv({ db, ...(erase ? { erase } : {}) });
        await kv.put("a", { v: TEXT });
        expect(left()).toBeGreaterThan(0);
        if (how === "put") await kv.put("a", undefined);
        else await kv.update("a", () => undefined);
        expect(await kv.get("a")).toBeUndefined();
        expect(left() === 0).toBe(erase === true);
      }
    }
  });

  test("only the keys it names empty the WAL", async () => {
    const { db, left } = open();
    const kv = sqliteKv({ db, erase: (k) => k.startsWith("held/") });
    await kv.put("plain", TEXT);
    await kv.put("plain", undefined);
    expect(left()).toBe(1);
    await kv.put("held/1", TEXT);
    await kv.put("held/1", undefined);
    expect(left()).toBe(0);
  });

  test("a reader in the way: the delete resolves, and the WAL is emptied once it is gone", async () => {
    const { file, db, left } = open();
    const due: { ms: number; fn: () => void }[] = [];
    const after: SqliteKvOptions["after"] = (ms, fn) => due.push({ ms, fn });
    const kv = sqliteKv({ db, erase: true, after });
    await kv.put("a", TEXT);
    await kv.put("b", TEXT);
    const other = new Database(file);
    other.exec("BEGIN");
    other.prepare("SELECT * FROM kit_kv").all();
    await kv.put("a", undefined);
    await kv.put("b", undefined);
    expect(await kv.list("")).toEqual([]);
    expect(left()).toBeGreaterThan(0);
    // One timer for both.
    expect(due.map((d) => d.ms)).toEqual([kitDefaults.kv.eraseRetryMs]);
    due.shift()?.fn();
    await kv.get("a");
    await Bun.sleep(1);
    expect(due).toHaveLength(1);
    other.exec("COMMIT");
    due.shift()?.fn();
    await kv.get("a");
    await Bun.sleep(1);
    expect(left()).toBe(0);
    expect(due).toHaveLength(0);
  });

  test("the start empties what an earlier process left in the WAL", async () => {
    const { file, db, left } = open();
    db.exec("PRAGMA secure_delete = ON");
    const before = sqliteKv({ db });
    await before.put("a", TEXT);
    await before.put("a", undefined);
    expect(left()).toBe(1);
    const kv = sqliteKv({ db: new Database(file), erase: true });
    await kv.get("a");
    expect(left()).toBe(0);
  });
});

describe("reader", () => {
  test("get and list do not wait for a transaction on `db`, and see the state before it; writes wait", async () => {
    const { file, db } = open();
    const kv = sqliteKv({
      db,
      reader: new Database(file, { readonly: true }),
    });
    await kv.put("a", 1);
    // What was awaited is there.
    expect(await kv.get("a")).toBe(1);
    let release = () => {};
    const open_ = new Promise<void>((r) => {
      release = r;
    });
    let wrote = false;
    const long = sqlTransaction(db, async () => {
      db.exec("UPDATE kit_kv SET value = '2' WHERE key = 'a'");
      // Inside it as well.
      expect(await kv.get("a")).toBe(1);
      await open_;
    });
    const write = kv
      .update("a", (v) => (v as number) + 10)
      .then(() => {
        wrote = true;
      });
    expect(await kv.get("a")).toBe(1);
    expect(await kv.list("a")).toEqual([{ key: "a", value: 1 }]);
    expect(wrote).toBe(false);
    release();
    await Promise.all([long, write]);
    // `update` read in its own transaction, after the long one.
    expect(await kv.get("a")).toBe(12);
  });

  test("refused: the same connection, another file, a database not in WAL mode", () => {
    const { file, db } = open();
    expect(() => sqliteKv({ db, reader: db })).toThrow("another connection");
    expect(() => sqliteKv({ db, reader: open().db })).toThrow("same file");
    expect(() =>
      sqliteKv({
        db: new Database(":memory:"),
        reader: new Database(":memory:"),
      }),
    ).toThrow("same file");
    db.exec("PRAGMA journal_mode = DELETE");
    expect(() => sqliteKv({ db, reader: new Database(file) })).toThrow("WAL");
  });
});
