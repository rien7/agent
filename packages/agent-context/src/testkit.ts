/**
 * Contract suite every ContextSource must pass. Framework-free: pass your
 * runner's `test` and a factory returning a source and the scopes to probe
 * (include at least one with `opening` and one without).
 */

import { checkBlocks } from "./core/blocks.ts";
import type { ContextScope, ContextSource } from "./core/source.ts";

type Register = (name: string, fn: () => Promise<void>) => void;

export interface SourceFixture {
  source: ContextSource;
  scopes: readonly ContextScope[];
}

function fail(what: string): never {
  throw new Error(what);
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

  register("a source that resolves serves every ref it gives", async () => {
    const { source, scopes } = await make();
    if (!source.resolve) return;
    for (const scope of scopes)
      for (const b of await source.blocks(scope)) {
        if (b.ref === undefined) continue;
        if ((await source.resolve(b.ref)) === null)
          fail(`ref ${b.ref} of ${b.id} does not resolve`);
      }
    if ((await source.resolve("none:none/00000000")) !== null)
      fail("an unknown ref resolved");
  });
}
