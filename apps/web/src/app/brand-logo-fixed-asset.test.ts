// Fails when the default tenant brand sets the name as text.
import { describe, it, expect, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MARK_LINES_D, MARK_OUTLINE_D, MARK_STROKE_WIDTH, WORDMARK_D } from "./brand-geometry";

vi.mock("../data/apiClient", () => ({ assetUrl: (s: string) => s }));
const { TenantBrand, WikisteadMark } = await import("./BrandLockup");

describe("TenantBrand", () => {
  it("renders the mark and outlined wordmark without a display name", () => {
    const html = renderToStaticMarkup(createElement(TenantBrand, {}));
    expect(html).toContain(`d="${MARK_OUTLINE_D}"`);
    expect(html).toContain(`d="${WORDMARK_D}"`);
    expect(html).toMatch(/<svg[^>]*data-testid="brand"/);
    // "Wikistead" appears only as an accessible name, never as rendered text.
    const textRuns = html.replace(/<title>[^<]*<\/title>/g, "").replace(/<[^>]+>/g, "");
    expect(textRuns, "no text node: the word is outlines").toBe("");
  });

  it("shows a tenant display name as text next to the mark", () => {
    const html = renderToStaticMarkup(createElement(TenantBrand, { name: "Acme Wiki" }));
    expect(html).toContain(`d="${MARK_OUTLINE_D}"`);
    expect(html).not.toContain(WORDMARK_D);
    expect(html).toMatch(/<span[^>]*data-testid="brand"[^>]*>Acme Wiki<\/span>/);
  });

  it("keeps the wordmark next to a custom logo when there is no name", () => {
    const html = renderToStaticMarkup(createElement(TenantBrand, { logoUrl: "/branding/logo" }));
    expect(html).toContain('data-testid="brand-logo"');
    expect(html).not.toContain(MARK_OUTLINE_D);
    expect(html).toContain(WORDMARK_D);
  });

  it("draws the canonical mark and keeps the animation hooks", () => {
    const html = renderToStaticMarkup(createElement(WikisteadMark, {}));
    expect([...html.matchAll(/<path[^>]* d="([^"]+)"/g)].map((m) => m[1])).toEqual([MARK_OUTLINE_D, MARK_LINES_D]);
    expect(html.match(/pathLength="1"/g)?.length, "the loading screen's draw animation needs pathLength on both").toBe(2);
    expect(html).toContain('data-testid="brand-mark"');
    expect(html).toContain(`stroke-width="${MARK_STROKE_WIDTH}"`);
  });
});

describe("TenantBrand on a renamed deployment", () => {
  it("shows a renamed product as text without the Wikistead mark or wordmark", () => {
    const html = renderToStaticMarkup(createElement(TenantBrand, { productName: "Acme Notes" }));
    expect(html).not.toContain(MARK_OUTLINE_D);
    expect(html).not.toContain(WORDMARK_D);
    expect(html).not.toContain("Wikistead");
    expect(html).toMatch(/<span[^>]*data-testid="brand"[^>]*>Acme Notes<\/span>/);
  });

  it("applies the same rule at the sign-in card size", () => {
    const html = renderToStaticMarkup(createElement(TenantBrand, { productName: "Acme Notes", size: "login" }));
    expect(html).not.toContain(MARK_OUTLINE_D);
    expect(html).toMatch(/<span[^>]*data-testid="brand"[^>]*>Acme Notes<\/span>/);
  });

  it("prefers a tenant display name over the product name", () => {
    const html = renderToStaticMarkup(createElement(TenantBrand, { productName: "Acme Notes", name: "Team Wiki" }));
    expect(html).toMatch(/>Team Wiki<\/span>/);
    expect(html).not.toContain("Acme Notes");
    expect(html).not.toContain(MARK_OUTLINE_D);
  });

  it("keeps the lockup for the default product name", () => {
    for (const productName of ["Wikistead", undefined, null, ""]) {
      const html = renderToStaticMarkup(createElement(TenantBrand, { productName }));
      expect(html).toContain(`d="${MARK_OUTLINE_D}"`);
      expect(html).toContain(`d="${WORDMARK_D}"`);
    }
  });
});
