/**
 * A scripted channel for tests: records what it was asked to do and fails
 * where the script says.
 */

import {
  type Channel,
  ChannelError,
  type ChannelTarget,
  type OutPart,
} from "./channels.ts";

export interface ScriptedChannelOptions {
  id?: string;
  maxChars?: number;
  /** Fail the n-th send call (0-based) with this error. */
  failSend?: (n: number, part: OutPart) => ChannelError | Error | undefined;
  edit?: boolean;
  retract?: boolean;
}

export interface ScriptedChannel extends Channel {
  sent: {
    target: ChannelTarget;
    part: OutPart;
    key: string;
    externalId: string;
  }[];
  edited: { target: ChannelTarget; externalIds: string[]; parts: OutPart[] }[];
  retracted: { target: ChannelTarget; externalIds: string[] }[];
}

export function scriptedChannel(
  options: ScriptedChannelOptions = {},
): ScriptedChannel {
  let calls = 0;
  let next = 9000;
  const ch: ScriptedChannel = {
    id: options.id ?? "test",
    limits: { maxChars: options.maxChars ?? 4000 },
    sent: [],
    edited: [],
    retracted: [],
    async send(target, part, { key }) {
      const err = options.failSend?.(calls++, part);
      if (err) throw err;
      const prior = ch.sent.find((x) => x.key === key);
      if (prior) return { externalId: prior.externalId };
      const externalId = String(++next);
      ch.sent.push({ target, part, key, externalId });
      return { externalId };
    },
  };
  if (options.edit)
    ch.edit = async (target, externalIds, parts) => {
      ch.edited.push({
        target,
        externalIds: [...externalIds],
        parts: [...parts],
      });
    };
  if (options.retract)
    ch.retract = async (target, externalIds) => {
      ch.retracted.push({ target, externalIds: [...externalIds] });
    };
  return ch;
}

export { ChannelError };
