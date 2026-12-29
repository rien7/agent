import { describe, expect, test } from "bun:test";
import { errorShape, MASK, maskDeep, maskTokens } from "../src/index.ts";

const x = (n: number) => "aB3".repeat(n).slice(0, n);

describe("maskTokens", () => {
  // Made here, piece by piece: none is anyone's.
  const secrets: [string, string][] = [
    ["a model key", `sk-${x(24)}`],
    ["a GitHub token", `ghp_${x(36)}`],
    ["a fine-grained one", `github_pat_${x(40)}`],
    ["a GitLab token", `glpat-${x(20)}`],
    ["an npm token", `npm_${x(36)}`],
    ["a Slack token", `xoxb-${x(24)}`],
    ["an AWS key id", `AKIA${"A1".repeat(8)}`],
    ["a Google key", `AIza${x(35)}`],
    ["a Telegram bot's", `123456789:${x(35)}`],
    ["a JWT", `eyJ${x(12)}.${x(12)}.${x(12)}`],
    [
      "a private key",
      `-----BEGIN PRIVATE KEY-----\n${x(60)}\n-----END PRIVATE KEY-----`,
    ],
  ];
  for (const [what, secret] of secrets)
    test(`${what} goes, wherever it is`, () => {
      expect(maskTokens(`before ${secret} after`)).toBe(`before ${MASK} after`);
      expect(maskTokens(`https://host/x?k=${secret}&b=1`)).not.toContain(
        secret,
      );
    });

  test("a Telegram bot's goes from its API's URLs", () => {
    expect(
      maskTokens(`GET https://api.telegram.org/bot123456789:${x(35)}/getMe`),
    ).toBe(`GET https://api.telegram.org/bot${MASK}/getMe`);
  });

  test("headers and a URL's password go, and what is around them stays", () => {
    expect(maskTokens(`Bearer ${x(20)}`)).toBe(MASK);
    expect(maskTokens(`Authorization: Basic ${x(10)}==`)).toBe(
      `Authorization: ${MASK}`,
    );
    expect(maskTokens("postgres://me:hunter2@db/x")).toBe(
      `postgres://me:${MASK}@db/x`,
    );
  });

  test("plain text stays", () => {
    for (const text of [
      "basic authentication failed",
      "npm-install-checks",
      "at 12:00:18 up 23:09",
      "http://localhost:4810/x@y",
      "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
    ])
      expect(maskTokens(text)).toBe(text);
  });

  test("maskDeep masks every string in a value and keeps its shape", () => {
    const key = `sk-${x(24)}`;
    expect(maskDeep({ a: [key, 1, null], b: { c: `is ${key}` } })).toEqual({
      a: [MASK, 1, null],
      b: { c: `is ${MASK}` },
    });
    expect(maskDeep("ab", (t) => t.toUpperCase())).toBe("AB");
  });
});

describe("errorShape", () => {
  const same = (...texts: string[]) =>
    expect(new Set(texts.map(errorShape)).size).toBe(1);

  test("what differs from time to time goes", () => {
    same("timed out after 5000 ms", "timed out after 12 ms");
    same(
      "ENOENT: no such file, open '/home/a/x.txt'",
      "ENOENT: no such file, open '/tmp/other'",
    );
    same("cannot read /var/log/a.log", "cannot read ~/notes/b.md");
    same(
      "no session 3f2504e0-4f89-41d3-9a0c-0305e82c3301",
      "no session 11111111-2222-3333-4444-555555555555",
    );
    same("task-3f2a91bc is gone", "task-77c0d1ee is gone");
    same("GET https://a.test/x?q=1 failed", "GET http://b.test failed");
    same(`refused sk-${x(24)}`, `refused ghp_${x(36)}`);
  });

  test("what makes it another error stays", () => {
    expect(errorShape("HTTP 401: no")).not.toBe(errorShape("HTTP 503: no"));
    expect(errorShape("status code 404")).toBe("status code 404");
    expect(errorShape("rate limited")).toBe("rate limited");
    expect(errorShape("can't open the user's file")).toBe(
      "can't open the user's file",
    );
  });

  test("its first line, bounded, in little time", () => {
    expect(errorShape("  bad\n  at foo.ts:3")).toBe("bad");
    expect(errorShape("")).toBe("");
    const began = Date.now();
    expect(errorShape("a-".repeat(200_000)).length).toBeLessThanOrEqual(160);
    expect(Date.now() - began).toBeLessThan(500);
  });
});
