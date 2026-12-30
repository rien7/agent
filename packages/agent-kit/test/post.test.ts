import { expect, test } from "bun:test";
import { createInbox, createMemoryStore } from "@rien7/agent-inbox";
import { postAs } from "../src/index.ts";

test("postAs: the member joins first, and the entry says how it wakes", async () => {
  const inbox = createInbox({ store: createMemoryStore() });
  await inbox.saveStream({
    id: "c",
    kind: "chat",
    members: [
      { id: "o", kind: "person" },
      { id: "me", kind: "agent" },
    ],
    bindings: [],
  });
  const clock = { id: "clock", kind: "system" as const };
  const e = await postAs(inbox, "c", clock, { text: "due" }, "k1", {
    kind: "event",
    wake: "auto",
  });
  expect(e?.wake).toBe("auto");
  expect((await inbox.stream("c"))?.members.map((m) => m.id)).toContain(
    "clock",
  );
  const [item] = await inbox.list("me");
  expect(item?.waitingUnreadAs).toEqual({ auto: 1, screen: 0, never: 0 });
  // Without it, a system member's event waits on nobody, as before.
  await postAs(inbox, "c", clock, { text: "noted" }, "k2", { kind: "event" });
  expect((await inbox.list("me"))[0]?.waitingUnread).toBe(1);
  expect(await postAs(inbox, "none", clock, { text: "x" })).toBeNull();
});
