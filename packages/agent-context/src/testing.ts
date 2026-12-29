/**
 * Test doubles: a scripted source and a scripted host, for tests of hosts
 * and of the engine itself. Not for production use.
 */

import type { Block } from "./core/blocks.ts";
import { pageText, type Resolver } from "./core/card.ts";
import { matchesShort } from "./core/refs.ts";
import type { ContextScope, ContextSource } from "./core/source.ts";
import type { Observed, Surface } from "./core/surface.ts";
import type { ContextHost, OpenRequest, SessionSink } from "./engine.ts";

export interface ScriptedSourceOptions {
  /** Blocks per scope; a thrown error makes the source fail. */
  blocks: (scope: ContextScope) => readonly Block[];
}

export function scriptedSource(
  id: string,
  options: ScriptedSourceOptions,
): ContextSource {
  return { id, blocks: async (scope) => options.blocks(scope) };
}

/** A resolver over fixed records: full ref → text. Short refs find by id suffix. */
export function scriptedResolver(
  kinds: readonly string[],
  records: Readonly<Record<string, string>>,
  id = "scripted",
): Resolver {
  return {
    id,
    kinds,
    async resolve(ref, { budget, cursor }) {
      const text = records[ref.text];
      if (text === undefined) return null;
      const page = pageText(text, budget, cursor);
      return {
        ref: ref.text,
        kind: ref.kind,
        text: page.text,
        ...(page.more === undefined ? {} : { more: page.more }),
      };
    },
    async find(kind, suffix) {
      return Object.keys(records)
        .filter((r) => r.startsWith(`${kind}/`))
        .map((r) => r.slice(kind.length + 1))
        .filter((rid) => matchesShort(rid, suffix));
    },
  };
}

export interface ScriptedHost extends ContextHost {
  surface: Surface;
  opens: (OpenRequest & { session: string })[];
  resumes: (OpenRequest & { session: string })[];
  sends: Parameters<ContextHost["send"]>[0][];
  compactions: string[];
  closed: string[];
  /** What `observed` reports, per session (default: nothing known). */
  usage: Map<string, Observed>;
  /** The sink the session was opened (or last resumed) with. */
  sink(session: string): SessionSink;
  /** Make the next open fail with this message. */
  failNextOpen(message: string): void;
  /** Make the next resume or send fail with this error. */
  failNext(call: "resume" | "send", error: Error): void;
  /** While true, sent messages wait: their turn has not started when `send` returns. */
  waits: boolean;
}

export function scriptedHost(
  surface: Surface,
  capabilities: { resume?: boolean; compact?: boolean } = {
    resume: true,
    compact: true,
  },
): ScriptedHost {
  let n = 0;
  let failure: string | null = null;
  const failing = new Map<"resume" | "send", Error>();
  const failed = (call: "resume" | "send") => {
    const error = failing.get(call);
    failing.delete(call);
    if (error) throw error;
  };
  const sinks = new Map<string, SessionSink>();
  const host: ScriptedHost = {
    surface,
    opens: [],
    resumes: [],
    sends: [],
    compactions: [],
    closed: [],
    usage: new Map(),
    sink: (s) => sinks.get(s) ?? fail(`no session ${s}`),
    failNextOpen: (m) => {
      failure = m;
    },
    failNext: (call, error) => {
      failing.set(call, error);
    },
    waits: false,
    open: async (request) => {
      if (failure !== null) {
        const m = failure;
        failure = null;
        throw new Error(m);
      }
      const session = `s${++n}`;
      sinks.set(session, request.sink);
      host.opens.push({ ...request, session });
      return session;
    },
    send: async (request) => {
      failed("send");
      host.sends.push(request);
      if (host.waits) return { pending: true };
    },
    close: async (session) => {
      host.closed.push(session);
    },
    observed: (session) => host.usage.get(session) ?? {},
  };
  if (capabilities.resume)
    host.resume = async (request) => {
      failed("resume");
      sinks.set(request.session, request.sink);
      host.resumes.push(request);
    };
  if (capabilities.compact)
    host.compact = async (session) => {
      host.compactions.push(session);
    };
  return host;
}

function fail(m: string): never {
  throw new Error(m);
}
