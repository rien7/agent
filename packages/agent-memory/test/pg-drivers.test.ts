/**
 * The driver adapters over the real wire protocol: PGlite behind
 * pglite-socket, reached through node-postgres and Bun.sql. PGlite has one
 * backend, so each driver keeps a single connection and the server accepts
 * one per driver; cases run one after another, never interleaved.
 */

import { afterAll, beforeAll, describe, test } from "bun:test";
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

const port = 40000 + Math.floor(Math.random() * 20000);
const url = `postgres://postgres@127.0.0.1:${port}/postgres`;
// Awaited before any test: starting one takes seconds, which would count
// against the first test's timeout.
const db = await PGlite.create();
const server = new PGLiteSocketServer({
  db,
  port,
  host: "127.0.0.1",
  maxConnections: 2,
});
const pool = new pg.Pool({ connectionString: url, max: 1 });
const bunSql = new SQL({ url, max: 1 });

beforeAll(() => server.start());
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
