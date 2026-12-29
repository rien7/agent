/**
 * Whether a file is one a skill is about (`paths` in its frontmatter).
 *
 * A glob has `*` and `?` within a segment, `**` over any number of them,
 * `[a-z]`, `{a,b}`, and `\` before a character meant as itself; one that
 * ends in `/` is all that is under it. Globs are relative to a project whose
 * place is not known here, so an absolute path matches when any end of it
 * does; a relative one has to match from its start.
 *
 * Globs come with skills of others, so the cost is bounded whatever they
 * say: no regular expressions, no backtracking over segments.
 *
 * Pure: no IO.
 */

/** Alternatives one glob may stand for; the rest are left out. */
const MOST = 32;

export function matchesPath(globs: readonly string[], path: string): boolean {
  const p = path.replaceAll("\\", "/");
  const absolute = /^(?:[a-z]:)?\//i.test(p);
  const names = segments(p);
  return globs.some((g) =>
    alternatives(g).some((one) => {
      const want = segments(one.endsWith("/") ? `${one}**` : one);
      if (want.length === 0) return false;
      // What `x/**` matches is under it, not `x` itself.
      if (want.at(-1) === "**") want.push("*");
      return under(absolute ? ["**", ...want] : want, names);
    }),
  );
}

const segments = (p: string) =>
  p.split("/").filter((s) => s !== "" && s !== ".");

/** `reach[i]`: the globs so far can account for the first `i` names. */
function under(globs: readonly string[], names: readonly string[]): boolean {
  let reach = names.map(() => false);
  reach.push(false);
  reach[0] = true;
  for (const g of globs) {
    let any = false;
    reach = reach.map((_, i) => {
      if (g === "**") {
        any ||= reach[i] as boolean;
        return any;
      }
      return (
        i > 0 && (reach[i - 1] as boolean) && fits(g, names[i - 1] as string)
      );
    });
  }
  return reach[names.length] as boolean;
}

type Part = "*" | ((c: string) => boolean);

function partsOf(glob: string): Part[] {
  const out: Part[] = [];
  const g = [...glob];
  for (let i = 0; i < g.length; i++) {
    const c = g[i] as string;
    if (c === "*") {
      if (out.at(-1) !== "*") out.push("*");
    } else if (c === "?") out.push(() => true);
    else if (c === "[") {
      const end = g.indexOf("]", i + 2);
      if (end < 0) {
        out.push((x) => x === "[");
        continue;
      }
      const not = g[i + 1] === "!" || g[i + 1] === "^";
      const set = g.slice(i + (not ? 2 : 1), end);
      out.push((x) => inSet(set, x) !== not);
      i = end;
    } else {
      const lit = c === "\\" && i + 1 < g.length ? (g[++i] as string) : c;
      out.push((x) => x === lit);
    }
  }
  return out;
}

function inSet(set: readonly string[], x: string): boolean {
  for (let i = 0; i < set.length; i++) {
    const from = set[i] as string;
    const to = set[i + 1] === "-" ? set[i + 2] : undefined;
    if (to === undefined) {
      if (x === from) return true;
    } else {
      if (x >= from && x <= to) return true;
      i += 2;
    }
  }
  return false;
}

/** One segment. Only the last `*` is ever tried again, so it is at most glob × name. */
function fits(glob: string, name: string): boolean {
  const parts = partsOf(glob);
  const s = [...name];
  let p = 0;
  let i = 0;
  let star = -1;
  let from = 0;
  while (i < s.length) {
    const part = parts[p];
    if (part === "*") {
      star = p++;
      from = i;
    } else if (part?.(s[i] as string)) {
      p++;
      i++;
    } else if (star >= 0) {
      p = star + 1;
      i = ++from;
    } else return false;
  }
  while (parts[p] === "*") p++;
  return p === parts.length;
}

/** `a/{b,c}` as `a/b` and `a/c`; braces that hold no comma stay as they are. */
function alternatives(glob: string): string[] {
  const done: string[] = [];
  const todo = [glob];
  while (todo.length && done.length + todo.length <= MOST) {
    const g = todo.pop() as string;
    const b = braces(g);
    if (!b) done.push(g);
    else
      todo.push(
        ...b.options
          .slice(0, MOST)
          .map((x) => g.slice(0, b.from) + x + g.slice(b.to)),
      );
  }
  return done;
}

function braces(
  g: string,
): { from: number; to: number; options: string[] } | null {
  for (let from = g.indexOf("{"); from >= 0; from = g.indexOf("{", from + 1)) {
    let depth = 0;
    let start = from + 1;
    const options: string[] = [];
    for (let i = from; i < g.length; i++) {
      const c = g[i];
      if (c === "\\") i++;
      else if (c === "{") depth++;
      else if (c === "," && depth === 1) {
        options.push(g.slice(start, i));
        start = i + 1;
      } else if (c === "}" && --depth === 0) {
        if (options.length === 0) break;
        options.push(g.slice(start, i));
        return { from, to: i + 1, options };
      }
    }
  }
  return null;
}
