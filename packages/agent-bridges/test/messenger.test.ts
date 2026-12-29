import { describe, expect, test } from "bun:test";
import {
  fetchPublicFile,
  plainText,
  privateAddress,
  sniffImage,
  TooLarge,
} from "../src/messenger/index.ts";

describe("plainText", () => {
  test("markers go, links show where they lead, references are their text", () => {
    for (const [from, to] of [
      ["## Title\n\n\n\ntext", "Title\n\ntext"],
      ["- a\n  * b\n1. c", "• a\n  • b\n1. c"],
      ["**bold**, __bold__, *it* and ~~gone~~", "bold, bold, it and gone"],
      ["> quoted", "quoted"],
      ["[docs](https://a.b/c)", "docs (https://a.b/c)"],
      ["![a cat](https://a.b/c.png)", "a cat (https://a.b/c.png)"],
      ["![](https://a.b/c.png)", "https://a.b/c.png"],
      ["see [the plan](notes:page/12)", "see the plan"],
      ["one\n\n---\n\ntwo", "one\n\ntwo"],
      ["2 * 3 * 4 and a*b*c", "2 * 3 * 4 and a*b*c"],
      ["nothing to do", "nothing to do"],
    ] as const)
      expect(plainText(from)).toBe(to);
  });

  test("code stays as it is", () => {
    expect(
      plainText("run `a **b** [c](d)` or\n```sh\n# not a title\n- x\n```"),
    ).toBe("run a **b** [c](d) or\n# not a title\n- x");
  });

  test("never longer than it was", () => {
    for (const s of ["[a](https://b.c)", "- a", "![](tel:1)", "`a`", "> a"])
      expect(plainText(s).length).toBeLessThanOrEqual(s.length);
  });
});

describe("fetchPublicFile", () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]);
  const web = (pages: Record<string, () => Response>) => {
    const asked: string[] = [];
    return {
      asked,
      options: {
        lookup: async (host: string) =>
          host === "inside.test"
            ? ["93.184.216.34", "10.0.0.8"]
            : ["93.184.216.34"],
        fetch: async (r: Request) => {
          asked.push(r.url);
          return pages[r.url]?.() ?? new Response("", { status: 404 });
        },
      },
    };
  };
  const to = (location: string) => () =>
    new Response(null, { status: 302, headers: { location } });

  test("a public file, over redirects; an image is known by its bytes", async () => {
    const { options } = web({
      "https://a.test/": to("/b"),
      "https://a.test/b": () =>
        new Response(PNG, { headers: { "content-type": "text/html" } }),
      "https://a.test/c": () =>
        new Response("hi", { headers: { "content-type": "text/plain; x=y" } }),
    });
    expect(await fetchPublicFile("https://a.test/", options)).toEqual({
      bytes: PNG,
      mediaType: "image/png",
    });
    expect((await fetchPublicFile("https://a.test/c", options)).mediaType).toBe(
      "text/plain",
    );
  });

  test("nothing inside is asked, also not on the way", async () => {
    const { asked, options } = web({
      "https://a.test/in": to("https://inside.test/"),
      "https://a.test/ip": to("https://[::1]/"),
      "https://a.test/http": to("http://a.test/"),
      "https://a.test/loop": to("https://a.test/loop"),
    });
    for (const [url, why] of [
      ["http://a.test/", "https"],
      ["https://127.0.0.1/", "public"],
      ["https://a.test/in", "public"],
      ["https://a.test/ip", "public"],
      ["https://a.test/http", "https"],
      ["https://a.test/loop", "redirects"],
      ["https://a.test/none", "404"],
    ] as const)
      await expect(fetchPublicFile(url, options)).rejects.toThrow(why);
    await new Promise((r) => setTimeout(r, 20));
    expect(asked.every((u) => u.startsWith("https://a.test/"))).toBe(true);
  });

  test("no more than it may be", async () => {
    const { options } = web({
      "https://a.test/": () => new Response(new Uint8Array(11)),
    });
    await expect(
      fetchPublicFile("https://a.test/", { ...options, maxBytes: 10 }),
    ).rejects.toBeInstanceOf(TooLarge);
  });
});

test("which addresses are not public", () => {
  for (const ip of [
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "::1",
    "::",
    "fe80::1",
    "fd00::1",
    "::ffff:10.0.0.1",
    "::ffff:a00:1",
    "64:ff9b::a00:1",
    "2002:a00:1::",
    "2001:0:a00:1::",
    "2001::1",
  ])
    expect([ip, privateAddress(ip)]).toEqual([ip, true]);
  for (const ip of [
    "93.184.216.34",
    "172.32.0.1",
    "2606:4700::1111",
    "2001:4860:4860::8888",
  ])
    expect([ip, privateAddress(ip)]).toEqual([ip, false]);
});

test("images by their bytes", () => {
  const b = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
  expect(sniffImage(b("GIF89a..."))).toBe("image/gif");
  expect(sniffImage(b("RIFF1234WEBP"))).toBe("image/webp");
  expect(sniffImage(b("RIFF1234WAVE"))).toBeNull();
  expect(sniffImage(b(""))).toBeNull();
});
