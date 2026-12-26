import { expect, test } from "bun:test";
import {
  type AskData,
  answerAsk,
  askBody,
  asksIn,
  createInbox,
  createMemoryStore,
  mayAnswer,
  readAnswer,
} from "../src/index.ts";

const ask: AskData = {
  id: "k1",
  for: "a",
  kind: "tool",
  title: "a asks to call save",
  options: [
    { id: "allow", label: "Allow" },
    { id: "deny", label: "Deny" },
  ],
};
const P = { id: "p", kind: "person" as const };
const A = { id: "a", kind: "agent" as const };

test("an ask reads without buttons; answers by event, by option text, or not at all", () => {
  expect(askBody(ask).text).toBe(
    "a asks to call save\n[allow] Allow  [deny] Deny",
  );
  const base = { replyTo: 3, author: P };
  expect(
    readAnswer(ask, 3, { ...base, kind: "message", text: " deny " }),
  ).toMatchObject({
    choice: "deny",
    by: "p",
  });
  expect(
    readAnswer(ask, 3, { ...base, kind: "message", text: "ALLOW" })?.choice,
  ).toBe("allow");
  expect(
    readAnswer(ask, 3, { ...base, kind: "message", text: "maybe" }),
  ).toBeUndefined();
  expect(
    readAnswer({ ...ask, text: true }, 3, {
      ...base,
      kind: "message",
      text: "maybe",
    })?.text,
  ).toBe("maybe");
  expect(
    readAnswer(ask, 4, { ...base, kind: "message", text: "deny" }),
  ).toBeUndefined();
  expect(mayAnswer(ask, P, [P, A])).toBe(true);
  expect(mayAnswer(ask, A, [P, A])).toBe(false);
  expect(mayAnswer({ ...ask, who: ["a"] }, A, [P, A])).toBe(true);
});

test("asksIn: open, answered by someone who may, closed", async () => {
  const inbox = createInbox({ store: createMemoryStore() });
  await inbox.saveStream({
    id: "s",
    kind: "chat",
    members: [P, A, { id: "sys", kind: "system" }],
    bindings: [],
  });
  const e1 = await inbox.append(
    "s",
    { author: "sys", kind: "event", body: askBody(ask) },
    { basis: null },
  );
  const e2 = await inbox.append(
    "s",
    { author: "sys", kind: "event", body: askBody({ ...ask, id: "k2" }) },
    { basis: null },
  );
  const seq = (r: typeof e1) => (r.status === "held" ? 0 : r.entry.seq);
  await answerAsk(inbox, "s", {
    ask,
    askSeq: seq(e1),
    by: "a",
    choice: "allow",
  });
  expect((await asksIn(inbox, "s")).map((x) => x.state)).toEqual([
    "open",
    "open",
  ]);
  await answerAsk(inbox, "s", {
    ask,
    askSeq: seq(e1),
    by: "p",
    choice: "deny",
  });
  await inbox.append(
    "s",
    {
      author: "sys",
      kind: "event",
      replyTo: seq(e2),
      body: {
        text: "closed",
        data: { ask_closed: { ask: "k2", for: "a", reason: "gone" } },
      },
    },
    { basis: null },
  );
  const states = await asksIn(inbox, "s");
  expect(states.map((x) => x.state)).toEqual(["answered", "closed"]);
  expect(states[0]?.answer).toMatchObject({ choice: "deny", by: "p" });
});
