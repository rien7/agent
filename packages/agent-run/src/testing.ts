/**
 * A scripted driver for tests: the test plays the runtime (`emit`), and the
 * driver records what the run asked of it.
 */

import type { Driver, DriverEvent } from "./driver.ts";

export interface ScriptedDriver extends Driver {
  emit(event: DriverEvent): void;
  steered: string[];
  /** Images steered in with each text, by index. */
  steeredImages: (readonly { path: string; mediaType?: string }[])[];
  /** The id given with each text, by index. */
  steerIds: (string | undefined)[];
  aborts: number;
  closes: number;
  binds: number;
  /** Whether `steer` is taken; default true. */
  canSteer: boolean;
  /** Tasks it was asked to stop. */
  stopped: string[];
  /** On abort, end the turn `aborted` by itself; default true. */
  abortEnds: boolean;
}

export function scriptedDriver(): ScriptedDriver {
  const listeners = new Set<(e: DriverEvent) => void>();
  const d: ScriptedDriver = {
    steered: [],
    steeredImages: [],
    steerIds: [],
    stopped: [],
    aborts: 0,
    closes: 0,
    binds: 0,
    canSteer: true,
    abortEnds: true,
    emit(e) {
      for (const l of [...listeners]) l(e);
    },
    async bind() {
      d.binds++;
    },
    events(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    async steer(text, images, id) {
      if (!d.canSteer) return false;
      d.steered.push(text);
      d.steeredImages.push(images ?? []);
      d.steerIds.push(id);
      return true;
    },
    async abort() {
      d.aborts++;
      if (d.abortEnds)
        queueMicrotask(() =>
          d.emit({ kind: "turn_ended", outcome: "aborted" }),
        );
    },
    async close() {
      d.closes++;
    },
  };
  return d;
}
