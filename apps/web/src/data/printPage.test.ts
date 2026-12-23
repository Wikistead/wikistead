// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from "vitest";
import { printPageHtml } from "./exportApi";

// printPageHtml returns false on 404 so the caller can fall back to printing the live surface.
describe("printPageHtml", () => {
  afterEach(() => vi.restoreAllMocks());

  it("returns false (fallback) when the page has no exportable HTML (404)", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("not found", { status: 404 }),
    );
    const before = document.querySelectorAll("iframe").length;
    expect(await printPageHtml("tok", "page-1")).toBe(false);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(String(url)).toContain("/pages/page-1/export.html");
    expect((init as RequestInit).headers).toMatchObject({ Authorization: "Bearer tok" });
    expect(document.querySelectorAll("iframe").length).toBe(before);
  });

  it("URL-encodes the page id in the export route", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("x", { status: 404 }));
    await printPageHtml("tok", "a/b c");
    expect(String(fetchSpy.mock.calls[0]![0])).toContain("/pages/a%2Fb%20c/export.html");
  });
});
