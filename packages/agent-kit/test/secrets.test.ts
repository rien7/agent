import { describe, expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore,
  type Stream,
} from "@rien7/agent-inbox";
import type { Bridge, BridgePort } from "@rien7/agent-inbox/bridges";
import {
  createAgent,
  memoryKv,
  prefixKv,
  type SecretStore,
  sealedSecrets,
} from "../src/index.ts";
import { scriptedAdapter } from "../src/testing.ts";

const key = (n: number, size = 32) => new Uint8Array(size).fill(n);

describe("sealedSecrets", () => {
  test("what is stored says nothing of the value; it opens with the key", async () => {
    const kv = memoryKv();
    const s = sealedSecrets({ kv, keys: [key(1)] });
    expect(await s.get("a")).toBeUndefined();
    await s.set("a", { token: "synthetic-token", at: 1 });
    expect(await s.get("a")).toEqual({ token: "synthetic-token", at: 1 });
    const first = JSON.stringify(await kv.get("a"));
    expect(first).not.toContain("synthetic-token");
    // The same value again looks like another.
    await s.set("a", { token: "synthetic-token", at: 1 });
    expect(JSON.stringify(await kv.get("a"))).not.toBe(first);
    await s.set("a", undefined);
    expect(await kv.list("")).toEqual([]);
  });

  test("another key, another name, a changed or a plain value: an error, never a value", async () => {
    const kv = memoryKv();
    const s = sealedSecrets({ kv, keys: [key(1)] });
    await s.set("a", "x");
    const other = sealedSecrets({ kv, keys: [key(2)] });
    await expect(other.get("a")).rejects.toThrow("does not open");
    await kv.put("b", await kv.get("a"));
    await expect(s.get("b")).rejects.toThrow("does not open");
    const sealed = (await kv.get("a")) as { data: string };
    const flipped = Buffer.from(sealed.data, "base64");
    flipped[0] = (flipped[0] as number) ^ 1;
    await kv.put("a", { ...sealed, data: flipped.toString("base64") });
    await expect(s.get("a")).rejects.toThrow("does not open");
    await kv.put("c", "in the clear");
    await expect(s.get("c")).rejects.toThrow("not sealed");
  });

  test("a new key in front: the old one still opens, the new one seals", async () => {
    const kv = memoryKv();
    await sealedSecrets({ kv, keys: [key(1)] }).set("a", "x");
    const both = sealedSecrets({ kv, keys: [key(2, 16), key(1)] });
    expect(await both.get("a")).toBe("x");
    await both.set("a", "y");
    expect(await sealedSecrets({ kv, keys: [key(2, 16)] }).get("a")).toBe("y");
  });

  test("a CryptoKey does as well; no key, or one of another length, is refused at once", async () => {
    const kv = memoryKv();
    const made = await crypto.subtle.generateKey(
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
    const s = sealedSecrets({ kv, keys: [made] });
    await s.set("a", 1);
    expect(await s.get("a")).toBe(1);
    expect(() => sealedSecrets({ kv, keys: [] })).toThrow("needs a key");
    expect(() => sealedSecrets({ kv, keys: [key(1, 12)] })).toThrow("12");
  });
});

test("an agent's bridges get a part each of the host's secrets, beside their place; without them, none", async () => {
  const CHAT: Stream = {
    id: "s",
    kind: "chat",
    members: [{ id: "a/b", kind: "agent" }],
    bindings: [],
  };
  const start = async (secrets?: SecretStore) => {
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(CHAT);
    const store = memoryKv();
    const ports = new Map<string, BridgePort>();
    const bridge = (id: string): Bridge => ({
      id,
      limits: { maxChars: 100 },
      send: async () => ({ externalId: "1" }),
      connect: async (port, signal) => {
        ports.set(id, port);
        await port.secrets?.set("token", `of ${id}`);
        await port.kv.set("place", 1);
        await new Promise<void>((r) =>
          signal.addEventListener("abort", () => r(), { once: true }),
        );
      },
    });
    const agent = await createAgent({
      id: "a/b",
      inbox,
      runtime: scriptedAdapter(),
      store,
      ...(secrets ? { secrets } : {}),
      bridges: [bridge("one"), bridge("two")],
    });
    await agent.start();
    const end = Date.now() + 2_000;
    while (ports.size < 2 || (await store.list("kv/")).length < 2) {
      if (Date.now() > end) throw new Error("not connected");
      await new Promise((r) => setTimeout(r, 3));
    }
    await agent.close();
    return { ports, store };
  };

  const kept = memoryKv();
  const kv = prefixKv(kept, "secrets/");
  const { ports, store } = await start(sealedSecrets({ kv, keys: [key(1)] }));
  expect((await kept.list("")).map((x) => x.key).sort()).toEqual([
    "secrets/a%2Fb/bridge/one/token",
    "secrets/a%2Fb/bridge/two/token",
  ]);
  expect(await ports.get("two")?.secrets?.get("token")).toBe("of two");
  expect(JSON.stringify(await store.list(""))).not.toContain("of one");

  const none = await start();
  expect(none.ports.get("one")).not.toHaveProperty("secrets");
});
