/**
 * Person `seq`s: a client numbers its mutations 1, 2, 3, … The server keeps
 * the last it ran for each `(space, client)`. One at or below it was already
 * run and is not run again. A gap still runs: a lost mutation is the client's
 * to send again, in order.
 *
 * Pure.
 */

/** `last`: the last seq run for this client, if any. */
export function checkSeq(
  last: number | undefined,
  seq: number,
): "run" | "already" {
  if (!Number.isSafeInteger(seq) || seq < 1)
    throw new RangeError(`seq must be a positive integer: ${seq}`);
  return last !== undefined && seq <= last ? "already" : "run";
}
