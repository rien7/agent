/**
 * The subset of a Postgres driver the PG backends use. PGlite matches it as
 * is; `fromNodePg` and `fromBunSql` adapt node-postgres pools and `Bun.sql`.
 * The backends only send text and integer parameters (JSON travels as text
 * cast to `jsonb`) and read `jsonb` back as text, so drivers' type parsing
 * does not matter.
 *
 * Shared by every PG backend in this repo (the memory store imports it).
 */

export interface PgQueryable {
  query(text: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
}

export interface PgClient extends PgQueryable {
  /** Run `fn` on one connection between BEGIN and COMMIT; roll back if it throws. */
  transaction<T>(fn: (tx: PgQueryable) => Promise<T>): Promise<T>;
}

/** node-postgres `Pool` (or anything with `query` and `connect`). */
export interface NodePgPool extends PgQueryable {
  connect(): Promise<PgQueryable & { release(err?: Error | boolean): void }>;
}

export function fromNodePg(pool: NodePgPool): PgClient {
  return {
    query: (text, params) => pool.query(text, params),
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const out = await fn(client);
        await client.query("COMMIT");
        client.release();
        return out;
      } catch (err) {
        try {
          await client.query("ROLLBACK");
          client.release();
        } catch {
          client.release(true);
        }
        throw err;
      }
    },
  };
}

/** `Bun.sql` / `new SQL(url)`: `unsafe` for parameterised text, `begin` for transactions. */
export interface BunSql {
  unsafe(text: string, params?: unknown[]): PromiseLike<unknown[]>;
  begin<T>(fn: (tx: BunSql) => Promise<T>): Promise<T>;
}

export function fromBunSql(sql: BunSql): PgClient {
  const wrap = (s: BunSql): PgQueryable => ({
    query: async (text, params) => ({
      rows: [...(await s.unsafe(text, params ?? []))],
    }),
  });
  return {
    ...wrap(sql),
    transaction: (fn) => sql.begin((tx) => fn(wrap(tx))),
  };
}

/** Escape LIKE wildcards (default escape character `\`). */
export const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);
