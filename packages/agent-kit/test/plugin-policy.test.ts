import { describe, expect, test } from "bun:test";
import {
  type PluginActivity,
  pluginTerms,
  watchPlugins,
} from "../src/index.ts";

describe("pluginTerms", () => {
  test("no policy: everything on, as the plugin says", () => {
    const t = pluginTerms();
    expect(t.enabled).toBe(true);
    expect(t.hasSkill("any")).toBe(true);
    const s = t.server("s");
    expect(s).toMatchObject({ enabled: true, ask: "never" });
    expect(s.hasTool("x")).toBe(true);
    expect(s.effect("x")).toBeUndefined();
    expect(s.exposure).toBeUndefined();
    expect(s.timeoutMs).toBeUndefined();
  });

  test("each field at the strictest value any layer sets, whatever the order", () => {
    const a = {
      skills: { only: ["one", "two"] },
      allServers: { timeoutMs: 30_000, ask: "writes" as const },
      servers: {
        s: {
          tools: { only: ["a", "b", "c"] },
          effects: { a: "read" as const },
          exposure: "always" as const,
        },
      },
    };
    const b = {
      skills: { deny: ["two"] },
      servers: {
        s: {
          tools: { deny: ["c"] },
          effects: { a: "write" as const, b: "read" as const },
          timeoutMs: 5_000,
          exposure: "discover" as const,
        },
        off: { enabled: false },
      },
    };
    for (const layers of [
      [a, b],
      [b, a],
    ]) {
      const t = pluginTerms(layers);
      expect(["one", "two", "three"].filter(t.hasSkill)).toEqual(["one"]);
      const s = t.server("s");
      expect(["a", "b", "c", "d"].filter(s.hasTool)).toEqual(["a", "b"]);
      expect(s.effect("a")).toBe("write");
      // One layer alone may say a tool does less than its annotations.
      expect(s.effect("b")).toBe("read");
      expect(s.ask).toBe("writes");
      expect(s.timeoutMs).toBe(5_000);
      expect(s.exposure).toBe("discover");
      expect(t.server("off").enabled).toBe(false);
      expect(t.server("other")).toMatchObject({
        enabled: true,
        ask: "writes",
        timeoutMs: 30_000,
      });
    }
    expect(pluginTerms([{}, { enabled: false }]).enabled).toBe(false);
    expect(
      pluginTerms([
        { allServers: { ask: "always" } },
        { servers: { s: { ask: "never" } } },
      ]).server("s").ask,
    ).toBe("always");
  });
});

describe("watchPlugins", () => {
  test("the snapshot agrees with each event; a part said again unchanged is not news", () => {
    let t = 1;
    const seen: PluginActivity[] = [];
    const w = watchPlugins(
      () => t,
      (e) => seen.push(e),
    );
    w.installed("p", { version: "1" });
    w.installed("q");
    expect(w.list()).toEqual([
      { plugin: "p", about: { version: "1" }, parts: [] },
      { plugin: "q", parts: [] },
    ]);
    w.set("p", "server:s", { kind: "mcp", name: "s", state: "starting" });
    t = 2;
    w.set("p", "server:s", { kind: "mcp", name: "s", state: "starting" });
    w.set("p", "server:s", {
      kind: "mcp",
      name: "s",
      state: "ready",
      tools: 3,
    });
    expect(seen.map((e) => e.part?.state)).toEqual(["starting", "ready"]);
    expect(w.list()[0]?.parts).toEqual([
      {
        id: "server:s",
        kind: "mcp",
        name: "s",
        state: "ready",
        tools: 3,
        since: 2,
      },
    ]);
    expect(seen.at(-1)?.part).toEqual(w.list()[0]?.parts[0]);
    w.set("p", "server:s", null);
    w.set("p", "server:s", null);
    expect(seen.at(-1)).toEqual({
      kind: "plugin",
      plugin: "p",
      id: "server:s",
      part: null,
    });
    expect(seen).toHaveLength(3);
    expect(w.list()[0]?.parts).toEqual([]);
  });
});
