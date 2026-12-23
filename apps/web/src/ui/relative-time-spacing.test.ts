// @vitest-environment happy-dom
// Japanese relative times drop ICU's space between number and unit, and the page meta row uses the
// type tokens.
import { describe, it, expect, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (k: string) => k, i18n: { language: "ja" } }) }));
vi.mock("../data/queries", () => ({ useMemberIdentity: () => ({ data: undefined }) }));

const { relTime } = await import("./relative-time");
const { PageMeta } = await import("../app/PageMeta");

const ago = (secs: number) => new Date(Date.now() - secs * 1000).toISOString();

describe("relTime spacing", () => {
  it.each([
    [6 * 86400, "6日前"],
    [3 * 3600, "3時間前"],
    [5 * 60, "5分前"],
    [2 * 31536000, "2年前"],
  ])("renders %ss ago as %s in ja, with no gap between number and unit", (secs, want) => {
    expect(relTime(ago(secs), "ja").rel).toBe(want);
  });

  it("other locales keep the space their pattern carries", () => {
    expect(relTime(ago(6 * 86400), "en").rel).toBe("6 days ago");
    expect(relTime(ago(6 * 86400), "ko").rel).toBe("6일 전");
    expect(relTime(ago(6 * 86400), "de").rel).toBe("vor 6 Tagen");
  });
});

describe("the page meta row uses the type tokens", () => {
  const html = renderToStaticMarkup(createElement(PageMeta, {
    createdBy: "user:a", createdByName: "Alice", updatedAt: ago(6 * 86400),
  }));

  it("the row is --text-sm, not a hand-picked rem", () => {
    expect(html).toContain("text-[length:var(--text-sm)]");
    expect(html).not.toContain("text-[0.72rem]");
  });

  it("the author name never drops below --text-xs", () => {
    expect(html).toMatch(/text-\[length:max\(0\.8em,var\(--text-xs\)\)\][^>]*>Alice</);
  });

  it("the time is one string without the stray gap", () => {
    expect(html).toMatch(/data-testid="page-meta-time">6日前</);
  });
});
