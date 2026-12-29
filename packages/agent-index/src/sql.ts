/**
 * The subset of `bun:sqlite` / `node:sqlite` (`DatabaseSync`) the SQLite
 * backends use, so either connection can be passed. Shared by every
 * package with a SQLite backend, like `PgClient` for Postgres.
 */

export interface SqlDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): SqlStatement;
}
export interface SqlStatement {
  run(...params: SqlValue[]): unknown;
  get(...params: SqlValue[]): unknown;
  all(...params: SqlValue[]): unknown[];
}
export type SqlValue = string | number | null;

/**
 * One queue per connection, shared by every store on it. A transaction that
 * awaits between its statements keeps the connection to itself: anything
 * else on it waits, so no write lands in another store's transaction (and is
 * lost when that rolls back), and no `BEGIN` meets one already open.
 *
 * Every statement of a SQLite store goes through `sqlQueue` or
 * `sqlTransaction`. `fn` must not queue on the same connection: it would wait
 * for itself. Setup at creation (schema, migrations) runs at once, so
 * `sqlSetup` refuses while a queued transaction is open.
 */
interface Line {
  tail: Promise<unknown>;
  open: boolean;
}
const lines = new WeakMap<SqlDatabase, Line>();
const lineOf = (db: SqlDatabase): Line => {
  let l = lines.get(db);
  if (!l) {
    l = { tail: Promise.resolve(), open: false };
    lines.set(db, l);
  }
  return l;
};

/** Run `fn` on `db` once everything queued on it before is done. */
export function sqlQueue<T>(
  db: SqlDatabase,
  fn: () => T | Promise<T>,
): Promise<T> {
  const l = lineOf(db);
  const run = l.tail.then(fn);
  l.tail = run.catch(() => undefined);
  return run;
}

/** `fn` in `BEGIN IMMEDIATE` … `COMMIT`, queued; it rolls back if `fn` throws. */
export function sqlTransaction<T>(
  db: SqlDatabase,
  fn: () => T | Promise<T>,
): Promise<T> {
  const l = lineOf(db);
  return sqlQueue(db, async () => {
    db.exec("BEGIN IMMEDIATE");
    l.open = true;
    try {
      const out = await fn();
      db.exec("COMMIT");
      return out;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    } finally {
      l.open = false;
    }
  });
}

/** Run a store's setup on `db` now; throws while a queued transaction is open, which the setup would join. */
export function sqlSetup<T>(db: SqlDatabase, fn: () => T): T {
  if (lines.get(db)?.open)
    throw new Error(
      "a transaction is open on this connection: create its stores before using them",
    );
  return fn();
}
