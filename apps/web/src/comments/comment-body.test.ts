// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { commentBodyDom } from "./CommentBody";

function draw(body: string): HTMLElement {
  const host = document.createElement("div");
  host.appendChild(commentBodyDom(body));
  return host;
}

describe("a comment's text", () => {
  it("draws emphasis and turns addresses into links that open elsewhere", () => {
    const host = draw("**bold** see https://example.com/a?b=1&c=2. and [docs](https://example.org)\nhttps://example.net/xです");
    expect(host.querySelector("strong")?.textContent).toBe("bold");
    const links = Array.from(host.querySelectorAll("a"));
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["https://example.com/a?b=1&c=2", "https://example.org", "https://example.net/x"]);
    for (const a of links) expect([a.target, a.rel]).toEqual(["_blank", "noopener noreferrer nofollow"]);
    expect(host.textContent).toBe("bold see https://example.com/a?b=1&c=2. and docs\nhttps://example.net/xです");
  });

  it("keeps markup, script addresses and block syntax as inert text", () => {
    const source = "<img src=x onerror=alert(1)>\n[x](javascript:alert(1))\n# not a heading\n:::embed-page\n`https://in.code`";
    const host = draw(source);
    expect(host.querySelectorAll("img, a, h1, iframe").length).toBe(0);
    expect(host.textContent).toBe("<img src=x onerror=alert(1)>\nx\n# not a heading\n:::embed-page\nhttps://in.code");
  });
});
