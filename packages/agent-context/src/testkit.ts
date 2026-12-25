/**
 * Contract suites every ContextSource and every Resolver must pass.
 * Framework-free: pass your runner's `test` and a factory.
 */

import { checkBlocks } from "./core/blocks.ts";
import type { Resolver, ResolveScope } from "./core/card.ts";
import { parseRef, shortSuffix } from "./core/refs.ts";
import type { ContextScope, ContextSource } from "./core/source.ts";

type Register = (name: string, fn: () => Promise<void>) => void;

function fail(what: string): never {
  throw new Error(what);
}

export interface SourceFixture {
  source: ContextSource;
  /** Scopes to probe: include at least one with `opening` and one without. */
  scopes: readonly ContextScope[];
  /** Resolvers that must serve every ref the source gives. */
  resolvers?: readonly Resolver[];
}

export function sourceContract(
  register: Register,
  make: () => Promise<SourceFixture> | SourceFixture,
) {
  register("blocks are well formed and name the source", async () => {
    const { source, scopes } = await make();
    for (const scope of scopes) {
      const blocks = await source.blocks(scope);
      const problems = checkBlocks(blocks);
      if (problems.length)
        fail(`malformed blocks: ${JSON.stringify(problems)}`);
      for (const b of blocks)
        if (b.source !== source.id)
          fail(`block ${b.id} names source ${b.source}, not ${source.id}`);
    }
  });

  register("opening blocks only while an opening is built", async () => {
    const { source, scopes } = await make();
    for (const scope of scopes) {
      if (scope.opening) continue;
      for (const b of await source.blocks(scope))
        if (b.delivery === "opening")
          fail(`opening block ${b.id} outside an opening`);
    }
  });

  register("the same scope gives the same blocks", async () => {
    const { source, scopes } = await make();
    for (const scope of scopes) {
      const a = JSON.stringify(await source.blocks(scope));
      const b = JSON.stringify(await source.blocks(scope));
      if (a !== b)
        fail(`blocks changed between two reads of one scope: ${a} / ${b}`);
    }
  });

  register(
    "every ref it gives is a reference its resolvers serve",
    async () => {
      const { source, scopes, resolvers } = await make();
      for (const scope of scopes)
        for (const b of await source.blocks(scope)) {
          if (b.ref === undefined) continue;
          const ref = parseRef(b.ref, {});
          if (!ref || ref.form !== "full")
            fail(`ref ${b.ref} of ${b.id} is not a full reference`);
          if (!resolvers) continue;
          const r = resolvers.find((x) => x.kinds.includes(ref.kind));
          if (!r) fail(`no resolver for ${ref.kind}`);
          const card = await r.resolve(ref, {
            scope: { conversation: scope.conversation },
            budget: 10_000,
          });
          if (!card) fail(`ref ${b.ref} of ${b.id} does not resolve`);
        }
    },
  );
}

export interface ResolverFixture {
  resolver: Resolver;
  /** Full refs of records that exist, of the resolver's kinds. */
  known: readonly string[];
  scope?: ResolveScope;
}

export function resolverContract(
  register: Register,
  make: () => Promise<ResolverFixture> | ResolverFixture,
) {
  const full = (text: string) => {
    const ref = parseRef(text, {});
    if (!ref || ref.form !== "full") fail(`${text} is not a full reference`);
    return ref;
  };
  const scopeOf = (f: ResolverFixture) => f.scope ?? { conversation: "c" };

  register("known refs resolve to their own card", async () => {
    const f = await make();
    if (f.known.length === 0) fail("the fixture names no known refs");
    for (const text of f.known) {
      const ref = full(text);
      if (!f.resolver.kinds.includes(ref.kind))
        fail(`${text} is not of the resolver's kinds`);
      const card = await f.resolver.resolve(ref, {
        scope: scopeOf(f),
        budget: 10_000,
      });
      if (!card) fail(`${text} did not resolve`);
      if (card.ref !== text || card.kind !== ref.kind)
        fail(`${text} resolved to ${card.ref} (${card.kind})`);
    }
  });

  register("an unknown record is null, not an error", async () => {
    const f = await make();
    const kind = f.resolver.kinds[0] as string;
    const card = await f.resolver.resolve(full(`${kind}/no-such-record-0`), {
      scope: scopeOf(f),
      budget: 1000,
    });
    if (card !== null) fail("an unknown record resolved");
  });

  register("pages within the budget add up to the whole text", async () => {
    const f = await make();
    for (const text of f.known) {
      const ref = full(text);
      const whole = await f.resolver.resolve(ref, {
        scope: scopeOf(f),
        budget: 1_000_000,
      });
      if (!whole || whole.more !== undefined) fail(`${text}: no single page`);
      const parts: string[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 10_000; i++) {
        const page = await f.resolver.resolve(ref, {
          scope: scopeOf(f),
          budget: 8,
          ...(cursor === undefined ? {} : { cursor }),
        });
        if (!page) fail(`${text}: a page did not resolve`);
        parts.push(page.text);
        if (page.more === undefined) break;
        if (page.more === cursor) fail(`${text}: the cursor did not move`);
        cursor = page.more;
      }
      const joined = parts.join("\n").replace(/\s+/g, "");
      if (joined !== whole.text.replace(/\s+/g, ""))
        fail(`${text}: pages do not add up to the text`);
    }
  });

  register("short references find their record", async () => {
    const f = await make();
    if (!f.resolver.find) return;
    for (const text of f.known) {
      const ref = full(text);
      const suffix = shortSuffix(ref.id);
      if (suffix === null) continue;
      const ids = await f.resolver.find(ref.kind, suffix, scopeOf(f));
      if (!ids.includes(ref.id)) fail(`${suffix} did not find ${ref.id}`);
    }
  });
}
