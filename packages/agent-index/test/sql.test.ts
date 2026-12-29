import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  sqlQueue,
  sqlSecureDelete,
  sqlTransaction,
  sqlTruncateWal,
} from "../src/index.ts";

const TEXT = "synthetic-text-to-look-for";
function open() {
  const file = join(mkdtempSync(join(tmpdir(), "sql-")), "a.db");
  const db = new Database(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 1234");
  db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  return { file, db };
}
const has = (file: string) => readFileSync(file).includes(TEXT);
const timeout = (db: Database) => db.prepare("PRAGMA busy_timeout").get();

test("a row deleted under sqlSecureDelete is in neither file once the WAL is emptied", async () => {
  for (const secure of [false, true]) {
    const { file, db } = open();
    // Off is the default in some builds of SQLite, not in all.
    db.exec("PRAGMA secure_delete = OFF");
    if (secure) sqlSecureDelete(db);
    db.prepare("INSERT INTO t VALUES (1, ?)").run(TEXT);
    db.exec("DELETE FROM t");
    expect(has(`${file}-wal`)).toBe(true);
    expect(await sqlTruncateWal(db)).toBe(true);
    expect(statSync(`${file}-wal`).size).toBe(0);
    expect(has(file)).toBe(!secure);
    expect(timeout(db)).toEqual({ timeout: 1234 });
  }
});

test("sqlTruncateWal does not wait for a reader: it says false, and can be called again", async () => {
  const { file, db } = open();
  const other = new Database(file);
  other.exec("BEGIN");
  other.prepare("SELECT * FROM t").all();
  db.prepare("INSERT INTO t VALUES (1, 'x')").run();
  const from = performance.now();
  expect(await sqlTruncateWal(db)).toBe(false);
  // Well under the connection's own timeout.
  expect(performance.now() - from).toBeLessThan(1_000);
  expect(timeout(db)).toEqual({ timeout: 1234 });
  other.exec("COMMIT");
  expect(await sqlTruncateWal(db)).toBe(true);
});

test("sqlTruncateWal takes its turn, and has nothing to do without a WAL", async () => {
  const { db } = open();
  const order: string[] = [];
  const first = sqlTransaction(db, async () => {
    await new Promise((r) => setTimeout(r, 10));
    order.push("transaction");
  });
  const second = sqlTruncateWal(db).then((ok) => order.push(`emptied ${ok}`));
  await Promise.all([first, second]);
  expect(order).toEqual(["transaction", "emptied true"]);
  await expect(sqlQueue(db, () => sqlTruncateWal(db))).rejects.toMatchObject({
    code: "nested",
  });
  expect(await sqlTruncateWal(new Database(":memory:"))).toBe(true);
});
