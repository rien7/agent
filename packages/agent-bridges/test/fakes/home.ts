/** An inbox at home, with a stream that a bridge's chat is bound to. */
import {
  createInbox,
  createMemoryStore,
  type Inbox,
  type IngestInput,
} from "@rien7/agent-inbox";
import {
  type Bridge,
  type BridgeKv,
  type BridgeTarget,
  runBridges,
} from "@rien7/agent-inbox/bridges";

export const until = async (
  cond: () => boolean | Promise<boolean>,
  what: string,
  ms = 4_000,
) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 3));
  }
};

export async function home(
  bridge: Bridge,
  target: BridgeTarget,
  /** What the inbox fails to take, for now. */
  refuses: (text: string) => boolean = () => false,
) {
  /** All the bridge gave the inbox, as it gave it. */
  const given: Omit<IngestInput, "bridge">[] = [];
  const real = createInbox({
    store: createMemoryStore(),
    backoff: [0],
    maxAttempts: 3,
  });
  const inbox: Inbox = {
    ...real,
    port(id, o) {
      const port = real.port(id, o);
      return {
        ...port,
        ingest: async (input) => {
          given.push(input);
          if (refuses(input.body.text)) throw new Error("the disk is full");
          return port.ingest(input);
        },
      };
    },
  };
  await inbox.saveStream({
    id: "s",
    kind: "chat",
    members: [{ id: "me", kind: "agent" }],
    bindings: [{ bridge: bridge.id, ...target }],
  });
  const over = (map: Map<string, unknown>): BridgeKv => ({
    get: async (k) => structuredClone(map.get(k)),
    set: async (k, v) => {
      if (v === undefined) map.delete(k);
      else map.set(k, JSON.parse(JSON.stringify(v)));
    },
  });
  const place = new Map<string, unknown>();
  const kv = over(place);
  const secret = new Map<string, unknown>();
  const errors: unknown[] = [];
  /** `other`: the same place, taken up by another bridge (a restart). */
  const run = (
    other: Bridge = bridge,
    /** Null: a host that gives no place for secrets. */
    secrets: BridgeKv | null = over(secret),
  ) =>
    runBridges({
      inbox,
      bridges: [other],
      kv: () => kv,
      ...(secrets ? { secrets: () => secrets } : {}),
      reconnectMs: [5],
      onError: (_, e) => errors.push(e),
      // The bridge's own account speaks for the agent here.
      self: "me",
    });
  const view = () => inbox.history("s", { limit: 50 });
  const texts = async () =>
    (await view()).map((e) => (e.retracted ? "(retracted)" : e.text));
  const say = async (
    text: string,
    more: {
      attachments?: { name: string; uri: string }[];
      replyTo?: number;
    } = {},
  ) => {
    const { attachments, replyTo } = more;
    const r = await inbox.append(
      "s",
      {
        author: "me",
        body: { text, ...(attachments ? { attachments } : {}) },
        ...(replyTo === undefined ? {} : { replyTo }),
      },
      { basis: null },
    );
    if (!("entry" in r) || !r.entry) throw new Error("not written");
    await inbox.sync([bridge]);
    return r.entry.seq;
  };
  const change = async (
    target: number,
    kind: "edit" | "retract",
    text = "",
  ) => {
    await inbox.append(
      "s",
      { author: "me", kind, target, body: { text } },
      { basis: null },
    );
    await inbox.sync([bridge]);
  };
  /** How sending an entry went. */
  const delivery = async (seq: number) =>
    (await inbox.kept()).find((k) => k.entry.seq === seq)?.deliveries[0];
  return {
    inbox,
    given,
    place,
    secret,
    errors,
    run,
    view,
    texts,
    say,
    change,
    delivery,
  };
}
