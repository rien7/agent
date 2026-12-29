/**
 * A scripted bridge for tests: records what it was asked to do, fails where
 * the script says, and plays the other side (`say`, `receipt`, `status`).
 */

import {
  type Bridge,
  BridgeError,
  type BridgePort,
  type BridgeState,
  type BridgeTarget,
  type OutPart,
} from "./bridges.ts";

export interface ScriptedBridgeOptions {
  id?: string;
  maxChars?: number;
  /** Fail the n-th send call (0-based) with this error. */
  failSend?: (n: number, part: OutPart) => BridgeError | Error | undefined;
  edit?: boolean;
  retract?: boolean;
  /** It takes read receipts (`receipts`). */
  read?: boolean;
  /** It can start conversations: `open` gives the chats `open-1`, `open-2`… */
  open?: boolean;
  /** It shows typing (`typings`), each time for this long; `fail` makes a call fail. */
  typing?: { ms?: number; fail?: (n: number) => Error | undefined };
  /** It has an inbound side; `say`, `receipt` and `status` reach its port while it is connected. */
  connect?: boolean;
}

/** A message as `say` takes it: what the bridge hands to `ingest`. */
export type ScriptedMessage = Parameters<BridgePort["ingest"]>[0];

export interface ScriptedBridge extends Bridge {
  sent: {
    target: BridgeTarget;
    part: OutPart;
    key: string;
    externalId: string;
  }[];
  edited: { target: BridgeTarget; externalIds: string[]; parts: OutPart[] }[];
  retracted: { target: BridgeTarget; externalIds: string[] }[];
  /** The receipts given to it: up to which message was read here. */
  receipts: { target: BridgeTarget; externalId: string }[];
  /** Where typing was shown, call by call, the failed ones too. */
  typings: BridgeTarget[];
  opened: { peer: string; title?: string; target: BridgeTarget }[];
  /** Whether `connect` is running. */
  readonly connected: boolean;
  /**
   * Someone outside writes. Resolves once the bridge handed it over, or at
   * once while it is not connected: then it is caught up at the next
   * connection.
   */
  say(message: ScriptedMessage): Promise<void>;
  /** `by` read up to a message; kept and handed over like a message. */
  receipt(target: BridgeTarget, externalId: string, by: string): Promise<void>;
  /** Live only: lost while not connected. */
  status(target: BridgeTarget, state: BridgeState): void;
}

type Outside = (port: BridgePort) => Promise<unknown>;

export function scriptedBridge(
  options: ScriptedBridgeOptions = {},
): ScriptedBridge {
  let calls = 0;
  let next = 9000;
  /** What happened outside, in order; the bridge's own place in it is in its kv. */
  const log: Outside[] = [];
  let live: BridgePort | null = null;
  let changed = () => {};
  let waiting: { upTo: number; done: () => void }[] = [];
  const handed = (upTo: number) => {
    for (const w of waiting) if (w.upTo <= upTo) w.done();
    waiting = waiting.filter((w) => w.upTo > upTo);
  };
  const happen = (what: Outside): Promise<void> => {
    const upTo = log.push(what);
    if (!live) return Promise.resolve();
    changed();
    return new Promise((done) => waiting.push({ upTo, done }));
  };
  const b: ScriptedBridge = {
    id: options.id ?? "test",
    limits: { maxChars: options.maxChars ?? 4000 },
    sent: [],
    edited: [],
    retracted: [],
    receipts: [],
    typings: [],
    ...(options.typing?.ms === undefined
      ? {}
      : { typingMs: options.typing.ms }),
    opened: [],
    get connected() {
      return live !== null;
    },
    async send(target, part, { key }) {
      const err = options.failSend?.(calls++, part);
      if (err) throw err;
      const prior = b.sent.find((x) => x.key === key);
      if (prior) return { externalId: prior.externalId };
      const externalId = String(++next);
      b.sent.push({ target, part, key, externalId });
      return { externalId };
    },
    say: (message) => happen((port) => port.ingest(message)),
    receipt: (target, externalId, by) =>
      happen((port) => port.read(target, externalId, by)),
    status: (target, state) => live?.status(target, state),
  };
  if (options.edit)
    b.edit = async (target, externalIds, parts) => {
      b.edited.push({
        target,
        externalIds: [...externalIds],
        parts: [...parts],
      });
    };
  if (options.retract)
    b.retract = async (target, externalIds) => {
      b.retracted.push({ target, externalIds: [...externalIds] });
    };
  if (options.read)
    b.read = async (target, externalId) => {
      b.receipts.push({ target, externalId });
    };
  if (options.typing)
    b.typing = async (target) => {
      const n = b.typings.push(target) - 1;
      const err = options.typing?.fail?.(n);
      if (err) throw err;
    };
  if (options.open)
    b.open = async (peer, o) => {
      const target = { chat: `open-${b.opened.length + 1}` };
      b.opened.push({
        peer,
        ...(o?.title === undefined ? {} : { title: o.title }),
        target,
      });
      return target;
    };
  if (options.connect)
    b.connect = async (port, signal) => {
      const aborted = new Promise<void>((r) => {
        if (signal.aborted) r();
        else signal.addEventListener("abort", () => r(), { once: true });
      });
      live = port;
      try {
        let at = Number((await port.kv.get("at")) ?? 0);
        while (!signal.aborted) {
          const more = new Promise<void>((r) => {
            changed = r;
          });
          while (at < log.length && !signal.aborted) {
            await log[at]?.(port);
            await port.kv.set("at", ++at);
            handed(at);
          }
          await Promise.race([more, aborted]);
        }
      } finally {
        live = null;
        handed(Number.POSITIVE_INFINITY);
      }
    };
  return b;
}

export { BridgeError };
