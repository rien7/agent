/**
 * Conformance for drivers. Framework-free: pass your runner's `test`.
 *
 *   driverContract((name, fn) => test(name, fn), async () => ({
 *     driver,                          // bound to a conversation
 *     send: (text) => engine.send(...) // starts a turn
 *     stop: () => …                    // releases the session
 *   }));
 *
 * `send` must start a turn that runs until aborted when its text is "wait",
 * and completes otherwise.
 */

import type { Driver, DriverEvent } from "./driver.ts";

type Register = (name: string, fn: () => Promise<void>) => void;

export interface DriverFixture {
  driver: Driver;
  send(text: string): Promise<void>;
  stop?(): Promise<void>;
}

const until = async (cond: () => boolean, what: string, ms = 3_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};

export function driverContract(
  register: Register,
  make: () => Promise<DriverFixture>,
): void {
  register(
    "a turn ends completed, seen even when it ended before the bind",
    async () => {
      const f = await make();
      const got: DriverEvent[] = [];
      const off = f.driver.events((e) => got.push(e));
      try {
        await f.driver.bind();
        await f.send("hello");
        await f.driver.bind();
        await until(
          () => got.some((e) => e.kind === "turn_ended"),
          "turn_ended",
        );
        const end = got.find((e) => e.kind === "turn_ended");
        if (end?.kind !== "turn_ended" || end.outcome !== "completed")
          throw new Error(`expected completed, got ${JSON.stringify(end)}`);
      } finally {
        off();
        await f.stop?.();
      }
    },
  );

  register(
    "abort ends a running turn aborted; steer answers a boolean",
    async () => {
      const f = await make();
      const got: DriverEvent[] = [];
      const off = f.driver.events((e) => got.push(e));
      try {
        await f.driver.bind();
        await f.send("wait");
        await f.driver.bind();
        const steered = await f.driver.steer("more", undefined, "s1");
        if (typeof steered !== "boolean")
          throw new Error("steer must answer a boolean");
        await f.driver.abort();
        await until(
          () => got.some((e) => e.kind === "turn_ended"),
          "turn_ended after abort",
        );
        const end = got.find((e) => e.kind === "turn_ended");
        if (end?.kind !== "turn_ended" || end.outcome !== "aborted")
          throw new Error(`expected aborted, got ${JSON.stringify(end)}`);
      } finally {
        off();
        await f.stop?.();
      }
    },
  );

  register(
    "a driver that can stop tasks answers a boolean, for one that is not there too",
    async () => {
      const f = await make();
      try {
        await f.driver.bind();
        await f.send("wait");
        await f.driver.bind();
        const stopped = await f.driver.stopTask?.("no-such-task");
        if (f.driver.stopTask && typeof stopped !== "boolean")
          throw new Error("stopTask must answer a boolean");
        await f.driver.abort();
      } finally {
        await f.stop?.();
      }
    },
  );
}
