/**
 * Actor: who a mutation acts for. The agent, a person, or a plugin's own
 * work (a reminder firing). Apart from whose data it is: the space says that.
 *
 * Pure.
 */

export type Actor =
  | { readonly agent: string }
  | { readonly person: string }
  | { readonly plugin: string };

export type ActorKind = "agent" | "person" | "plugin";

export function actorKind(actor: Actor): ActorKind {
  if ("agent" in actor) return "agent";
  if ("person" in actor) return "person";
  return "plugin";
}

function idOf(actor: Actor): string {
  if ("agent" in actor) return actor.agent;
  if ("person" in actor) return actor.person;
  return actor.plugin;
}

export function sameActor(a: Actor, b: Actor): boolean {
  return actorKind(a) === actorKind(b) && idOf(a) === idOf(b);
}

/** `list` with `more` appended, each actor once, in the order first seen. */
export function addActors(
  list: readonly Actor[],
  more: readonly Actor[],
): Actor[] {
  const out = [...list];
  for (const a of more) if (!out.some((b) => sameActor(a, b))) out.push(a);
  return out;
}
