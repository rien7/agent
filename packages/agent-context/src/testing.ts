/**
 * Test doubles: a scripted source and a scripted host, for tests of hosts
 * and of the engine itself. Not for production use.
 */

import type { Block } from "./core/blocks.ts";
import type { ContextScope, ContextSource } from "./core/source.ts";
import type { Observed, Surface } from "./core/surface.ts";
import type { ContextHost, OpenRequest, SessionSink } from "./engine.ts";

export interface ScriptedSourceOptions {
  /** Blocks per scope; a thrown error makes the source fail. */
  blocks: (scope: ContextScope) => readonly Block[];
  /** Refs it can resolve: ref → full text. */
  refs?: Readonly<Record<string, string>>;
}

export function scriptedSource(
  id: string,
  options: ScriptedSourceOptions,
): ContextSource {
  const source: ContextSource = {
    id,
    blocks: async (scope) => options.blocks(scope),
  };
  const refs = options.refs;
  if (refs) source.resolve = async (ref) => refs[ref] ?? null;
  return source;
}

export interface ScriptedHost extends ContextHost {
  surface: Surface;
  opens: (OpenRequest & { session: string })[];
  resumes: (OpenRequest & { session: string })[];
  sends: {
    conversation: string;
    session: string;
    messageId: string;
    text: string;
  }[];
  compactions: string[];
  closed: string[];
  /** What `observed` reports, per session (default: nothing known). */
  usage: Map<string, Observed>;
  /** The sink the session was opened (or last resumed) with. */
  sink(session: string): SessionSink;
  /** Make the next open fail with this message. */
  failNextOpen(message: string): void;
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
      host.sends.push(request);
    },
    close: async (session) => {
      host.closed.push(session);
    },
    observed: (session) => host.usage.get(session) ?? {},
  };
  if (capabilities.resume)
    host.resume = async (request) => {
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
