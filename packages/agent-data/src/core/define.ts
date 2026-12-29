/**
 * Queries and mutations as plugins define them. A query is a read-only
 * function of its input and its reader (`by`); a mutation changes data, is
 * told who acts (`actor`) and says which tags it invalidated (`changed`).
 *
 * Inputs take any Standard Schema. Checking an input is the server's.
 *
 * Pure: definitions only; `run` is the plugin's.
 */

import type { Actor, ActorKind } from "./actor.ts";

/** The parts of Standard Schema this package reads. */
export interface StandardSchemaLike<T = unknown> {
  readonly "~standard": {
    readonly validate: (value: unknown) => unknown;
    readonly types?: { readonly output: T } | undefined;
  };
}

export type InputOf<S> = S extends StandardSchemaLike<infer T> ? T : unknown;

/** A list item: `id` is stable and unique within its list. */
export interface Item {
  readonly id: string;
}

/** A list result. A result of any other shape is a single value. */
export interface Items<T extends Item = Item> {
  readonly items: readonly T[];
}

export interface QueryContext {
  /** The reader. A query returns only what `by` may see. */
  by: Actor;
}

export interface MutationContext {
  /** Who the mutation acts for: its author, passed on with its tags. */
  actor: Actor;
  /** Says which tags this mutation's writes invalidate. */
  changed(tags: readonly string[]): void;
}

export interface QueryDef<S extends StandardSchemaLike, R> {
  readonly kind: "query";
  readonly name: string;
  readonly input: S;
  /** The names the result depends on, for this input. */
  readonly tags: (input: InputOf<S>) => readonly string[];
  readonly run: (input: InputOf<S>, ctx: QueryContext) => R | Promise<R>;
}

export interface MutationDef<S extends StandardSchemaLike, R> {
  readonly kind: "mutation";
  readonly name: string;
  readonly input: S;
  /** Who may call it. A caller of another kind is refused before it runs. */
  readonly callers: readonly ActorKind[];
  readonly run: (input: InputOf<S>, ctx: MutationContext) => R | Promise<R>;
}

/** Letters, digits, `_`, `-` and `.` (a host may prefix a plugin's name). */
export const NAME = /^[A-Za-z0-9_.-]{1,64}$/;

const KINDS: readonly ActorKind[] = ["agent", "person", "plugin"];

function checkName(name: string): void {
  if (!NAME.test(name)) throw new Error(`invalid name: ${name}`);
}

export function query<S extends StandardSchemaLike, R>(
  name: string,
  def: {
    input: S;
    tags: (input: InputOf<S>) => readonly string[];
    run: (input: InputOf<S>, ctx: QueryContext) => R | Promise<R>;
  },
): QueryDef<S, R> {
  checkName(name);
  return {
    kind: "query",
    name,
    input: def.input,
    tags: def.tags,
    run: def.run,
  };
}

/** `callers` defaults to `["agent"]`. */
export function mutation<S extends StandardSchemaLike, R>(
  name: string,
  def: {
    input: S;
    callers?: readonly ActorKind[];
    run: (input: InputOf<S>, ctx: MutationContext) => R | Promise<R>;
  },
): MutationDef<S, R> {
  checkName(name);
  const callers = [...new Set<ActorKind>(def.callers ?? ["agent"])];
  if (callers.length === 0) throw new Error(`${name}: no callers`);
  for (const c of callers)
    if (!KINDS.includes(c)) throw new Error(`${name}: unknown caller ${c}`);
  return { kind: "mutation", name, input: def.input, callers, run: def.run };
}
