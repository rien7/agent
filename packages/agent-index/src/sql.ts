import { AsyncLocalStorage } from "node:async_hooks";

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

export type SqlErrorCode =
  /** Queued from inside a call that has the connection: it would wait for itself. */
  | "nested"
  /** A store's setup while a transaction is open: it would join it. */
  | "transaction_open";

/** A use of a shared connection that is refused; nothing was run. */
export class SqlError extends Error {
  readonly code: SqlErrorCode;
  constructor(code: SqlErrorCode, message: string) {
    super(message);
    this.name = "SqlError";
    this.code = code;
  }
}

/**
 * One queue per connection, shared by every store on it. A transaction that
 * awaits between its statements keeps the connection to itself: anything
 * else on it waits, so no write lands in another store's transaction (and is
 * lost when that rolls back), and no `BEGIN` meets one already open.
 *
 * Every statement of a SQLite store goes through `sqlQueue` or
 * `sqlTransaction`. Queued from inside `fn`, on the same connection, a call
 * would wait for itself: it is refused (`SqlError`, `nested`), also through
 * another connection's queue in between. Who is inside is known by async
 * context, so an unrelated caller waits as ever, and so does work `fn` started
 * and left behind, once `fn` is done. What it cannot see is `fn` awaiting a
 * promise that someone outside made.
 *
 * Setup at creation (schema, migrations) runs at once, so `sqlSetup` refuses
 * while a queued transaction is open.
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

/** A queued call that is running. */
interface Hold {
  db: SqlDatabase;
  active: boolean;
}
const holds = new AsyncLocalStorage<readonly Hold[]>();
/** The calls this code runs inside of; one that is over holds nothing. */
const holding = () => (holds.getStore() ?? []).filter((h) => h.active);

/**
 * Run `fn` on `db` once everything queued on it before is done. Rejects with
 * `SqlError` `nested` when called from inside a queued call on `db`.
 */
export function sqlQueue<T>(
  db: SqlDatabase,
  fn: () => T | Promise<T>,
): Promise<T> {
  if (holding().some((h) => h.db === db))
    return Promise.reject(
      new SqlError(
        "nested",
        "this code runs inside a queued call or transaction on this SQLite connection, and would wait for itself: use the stores on the connection before or after it, not inside",
      ),
    );
  const l = lineOf(db);
  const run = l.tail.then(async () => {
    const hold: Hold = { db, active: true };
    try {
      return await holds.run([...holding(), hold], fn);
    } finally {
      hold.active = false;
    }
  });
  l.tail = run.catch(() => undefined);
  return run;
}

/**
 * `fn` in `BEGIN IMMEDIATE` … `COMMIT`, queued; it rolls back if `fn` throws.
 * Refused inside a queued call on `db`, as `sqlQueue` is.
 */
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

/**
 * Run a store's setup on `db` now. Throws `SqlError` `transaction_open` while
 * a queued transaction is open, which the setup would join. Inside
 * `sqlQueue(db, …)` none is, so a store can be created there at any time.
 */
export function sqlSetup<T>(db: SqlDatabase, fn: () => T): T {
  if (lines.get(db)?.open)
    throw new SqlError(
      "transaction_open",
      "a transaction is open on this SQLite connection, and a store created now would join it: create the connection's stores at start, before any is used, or create this one in its turn, outside the transaction: `await sqlQueue(db, () => create…({ db }))`",
    );
  return fn();
}

/**
 * From now on, what is deleted or written over through this connection is
 * zeroed in the database file (`PRAGMA secure_delete`), for every table.
 * SQLite leaves it on the page otherwise, until the page is used again. It
 * does nothing for what was deleted before (`VACUUM` does), for another
 * connection's deletes, or for the WAL (`sqlTruncateWal`).
 */
export function sqlSecureDelete(db: SqlDatabase): void {
  // It answers with a row, which `exec` drops.
  db.exec("PRAGMA secure_delete = ON");
}

/**
 * Move the WAL into the database file and empty it, queued like any other
 * call: the WAL has earlier versions of its pages until then, deleted rows
 * included. False: another connection is reading or writing, so some is left;
 * try again later. It does not wait for them, as that would block the
 * process. Without a WAL there is nothing to do, and it is true.
 */
export function sqlTruncateWal(db: SqlDatabase): Promise<boolean> {
  return sqlQueue(db, () => {
    const { timeout } = db.prepare("PRAGMA busy_timeout").get() as {
      timeout: number;
    };
    db.exec("PRAGMA busy_timeout = 0");
    try {
      const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as {
        busy: number;
      };
      return row.busy === 0;
    } catch (e) {
      // How a lock on the whole database is said.
      if (/locked|busy/i.test(e instanceof Error ? e.message : ""))
        return false;
      throw e;
    } finally {
      db.exec(`PRAGMA busy_timeout = ${timeout}`);
    }
  });
}
