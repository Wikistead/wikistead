import { describe, it, expect } from "vitest";
import { SafeHtml, html, joinSafe, unsafeHtml, escapeHtml } from "./safe-html";

// SafeHtml: html`` escapes interpolations, nested SafeHtml is not escaped twice, and unsafeHtml is
// the only raw pass-through.

describe("escapeHtml", () => {
  it("escapes all five HTML-significant characters", () => {
    expect(escapeHtml(`<a href="x" onclick='y'>&`)).toBe("&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;");
  });

  it("escapes & first so entities are encoded once", () => {
    expect(escapeHtml("&lt;")).toBe("&amp;lt;");
  });
});

describe("html`` tagged template", () => {
  it("returns a SafeHtml whose value is the built string", () => {
    const out = html`<p>hi</p>`;
    expect(out).toBeInstanceOf(SafeHtml);
    expect(out.value).toBe("<p>hi</p>");
    expect(out.toString()).toBe("<p>hi</p>");
  });

  it("escapes a string interpolation", () => {
    const evil = "<script>alert(1)</script>";
    const out = html`<div>${evil}</div>`.value;
    expect(out).toBe("<div>&lt;script&gt;alert(1)&lt;/script&gt;</div>");
    expect(out).not.toContain("<script>");
  });

  it("escapes an interpolation inside an attribute", () => {
    const evil = `x" onerror="alert(1)`;
    const out = html`<img alt="${evil}">`.value;
    expect(out).toContain("&quot;");
    expect(out).not.toContain(`onerror="alert`);
  });

  it("stringifies and escapes a number interpolation", () => {
    expect(html`<b>${42}</b>`.value).toBe("<b>42</b>");
  });

  it("inserts a nested SafeHtml without escaping it again", () => {
    const inner = html`<em>${"<b>"}</em>`;
    const outer = html`<p>${inner}</p>`.value;
    expect(outer).toBe("<p><em>&lt;b&gt;</em></p>");
    expect(outer).not.toContain("&amp;lt;");
  });
});

describe("joinSafe", () => {
  it("joins safe fragments keeping their markup", () => {
    const parts = ["a", "b"].map((c) => html`<li>${c}</li>`);
    expect(joinSafe(parts).value).toBe("<li>a</li><li>b</li>");
    expect(joinSafe(parts, "\n").value).toBe("<li>a</li>\n<li>b</li>");
  });

  it("does not escape the fragments again", () => {
    const parts = [html`<span>${"<x>"}</span>`];
    expect(joinSafe(parts).value).toBe("<span>&lt;x&gt;</span>");
  });
});

describe("unsafeHtml", () => {
  it("passes its argument through unchanged", () => {
    // Used by the table macro, whose body is already HTML; the server sanitizer cleans it.
    const out = unsafeHtml("<table><tr><td>ok</td></tr></table>");
    expect(out).toBeInstanceOf(SafeHtml);
    expect(out.value).toBe("<table><tr><td>ok</td></tr></table>");
  });
});
