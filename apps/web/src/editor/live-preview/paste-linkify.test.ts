// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { linkifyPaste } from "./paste-linkify";

// Paste linkify. Dangerous schemes never become links (safeHref) on either the text/plain or
// text/html path and fall back to a plain paste.
const call = (text: string, html = "", selectedText = "") => linkifyPaste({ text, html, selectedText });

describe("linkifyPaste", () => {
  it("prefers copied Markdown to its HTML, which has no title", () => {
    const md = '[a](https://example.com "t")';
    const html = '<a href="https://example.com">a</a>';
    expect(linkifyPaste({ text: "a", html, markdown: md, selectedText: "" })).toBe(md);
    expect(call(md, html)).toBe(md);
  });
  it("linkifies a bare http/https URL to [url](url)", () => {
    expect(call("https://example.com/a")).toBe("[https://example.com/a](https://example.com/a)");
    expect(call("http://x.test")).toBe("[http://x.test](http://x.test)");
  });

  it("uses the selection as the link text when text is selected", () => {
    expect(call("https://example.com", "", "my site")).toBe("[my site](https://example.com)");
  });

  it("does not linkify scheme-less, www. or plain strings", () => {
    expect(call("www.example.com")).toBeNull();
    expect(call("example.com")).toBeNull();
    expect(call("just some text")).toBeNull();
    expect(call("ftp://host/f")).toBeNull();
  });

  it("does not linkify a dangerous-scheme bare URL", () => {
    expect(call("javascript:alert(1)")).toBeNull();
    expect(call("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(call("vbscript:msgbox(1)")).toBeNull();
  });

  it("normalizes Chromium copy fragments (meta / StartFragment / style+rel)", () => {
    // The shapes Chromium puts on text/html when copying a link.
    expect(call("", '<meta charset="utf-8"><a href="https://ex.test/p">Docs</a>')).toBe("[Docs](https://ex.test/p)");
    expect(call("", '<html><body><!--StartFragment--><a href="https://ex.test/p">Docs</a><!--EndFragment--></body></html>')).toBe("[Docs](https://ex.test/p)");
    expect(call("", '<a href="https://ex.test/p" style="color:blue" rel="noopener" target="_blank">Docs</a>')).toBe("[Docs](https://ex.test/p)");
    expect(call("", '<meta charset="utf-8"><a style="text-decoration:underline" href="https://ex.test/p" rel="nofollow">Docs</a>')).toBe("[Docs](https://ex.test/p)");
  });

  it("normalizes a rich <a href> paste to [text](href)", () => {
    expect(call("", '<a href="https://example.com/p">Docs</a>')).toBe("[Docs](https://example.com/p)");
  });

  it("normalizes the editor's own rendered link span (cm-lp-link [data-href])", () => {
    // copying a link inside the editor yields the span (no <a>)
    expect(call("", '<span class="cm-lp-link" data-href="https://example.com/p">Docs</span>')).toBe("[Docs](https://example.com/p)");
    // dangerous scheme in a data-href span: plain paste
    expect(call("x", '<span class="cm-lp-link" data-href="javascript:alert(1)">x</span>')).toBeNull();
  });

  it("does not linkify a rich link with a dangerous href", () => {
    expect(call("click", '<a href="javascript:alert(1)">click</a>')).toBeNull();
    expect(call("x", '<a href="data:text/html,x">x</a>')).toBeNull();
  });

  it("leaves a rich paste with extra content around the link untouched (default paste)", () => {
    expect(call("a b", '<p>a <a href="https://x.test">b</a> c</p>')).toBeNull();
    expect(call("", '<a href="https://a.test">a</a><a href="https://b.test">b</a>')).toBeNull();
  });

  it("angle-wraps a URL containing parentheses so the Markdown link doesn't break", () => {
    expect(call("https://en.wikipedia.org/wiki/Foo_(bar)")).toBe("[https://en.wikipedia.org/wiki/Foo_(bar)](<https://en.wikipedia.org/wiki/Foo_(bar)>)");
  });

  it("escapes brackets and backslashes in the link text", () => {
    expect(call("https://x.test", "", "a]b[c")).toBe("[a\\]b\\[c](https://x.test)");
  });

  it("takes HTML link text as textContent and checks the href scheme", () => {
    // DOMParser does not run a nested <img onerror>; only the text survives.
    expect(call("", '<a href="https://x.test"><b>bold</b> link</a>')).toBe("[bold link](https://x.test)");
  });
});
