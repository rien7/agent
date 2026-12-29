/**
 * The driver adapters over the real wire protocol: PGlite behind
 * pglite-socket, reached through node-postgres and Bun.sql. PGlite has one
 * backend, so each driver keeps a single connection and the server accepts
 * one per driver; cases run one after another, never interleaved.
 */

import { afterAll, describe, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import {
  createPgIndex,
  fromBunSql,
  fromNodePg,
  type PgClient,
} from "@rien7/agent-index/pg";
import { indexContract } from "@rien7/agent-index/testkit";
import { SQL } from "bun";
import pg from "pg";
import { createPgStore } from "../src/store/pg-store.ts";
import { storeContract } from "../src/testkit/index.ts";

// Awaited before any test: starting one takes seconds, which would count
// against the first test's timeout.
const db = await PGlite.create();
const server = new PGLiteSocketServer({
  db,
  // One the system knows to be free: a number picked here may be taken.
  port: 0,
  host: "127.0.0.1",
  maxConnections: 2,
});
await server.start();
const url = `postgres://postgres@${server.getServerConn()}/postgres`;
const pool = new pg.Pool({ connectionString: url, max: 1 });
const bunSql = new SQL({ url, max: 1 });

afterAll(async () => {
  await pool.end();
  await bunSql.close();
  await server.stop();
  await db.close();
});

let n = 0;
const drivers: [string, () => PgClient][] = [
  ["node-postgres", () => fromNodePg(pool)],
  ["Bun.sql", () => fromBunSql(bunSql)],
];
for (const [name, client] of drivers) {
  describe(`${name}: store`, () =>
    storeContract(test, () =>
      createPgStore({ client: client(), space: "a", prefix: `d${n++}_` }),
    ));
  describe(`${name}: index`, () =>
    indexContract(test, () =>
      createPgIndex({ client: client(), prefix: `d${n++}_` }),
    ));
}
