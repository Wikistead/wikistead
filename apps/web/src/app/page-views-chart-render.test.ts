// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PageViewsChart, type DailyPoint } from "./PageViewsChart";

// Rendered chart: the x axis has date labels, and a single day is drawn as a dot (a one-point
// polyline draws nothing) so it is distinguishable from no data.
// Uses createElement because the web vitest config only picks up .test.ts files (no JSX).
const pt = (day: string, views: number): DailyPoint => ({ day, viewerClass: "member", views });
const render = (daily: DailyPoint[]) => renderToStaticMarkup(createElement(PageViewsChart, { daily }));
const count = (html: string, testid: string) => html.split(`data-testid="${testid}"`).length - 1;

describe("PageViewsChart rendering", () => {
  it("labels the x axis with dates", () => {
    const html = render([pt("2026-07-01", 3), pt("2026-07-02", 5), pt("2026-07-03", 4)]);
    expect(count(html, "page-views-xtick"), "expected a tick per day").toBe(3);
    expect(html, "ticks should contain a formatted date").toMatch(/page-views-xtick[^>]*>[^<]+</);
  });

  it("thins the labels over a long range instead of crowding them", () => {
    const daily = Array.from({ length: 90 }, (_, i) => {
      const d = new Date(Date.UTC(2026, 3, 1 + i)).toISOString().slice(0, 10);
      return pt(d, i);
    });
    const html = render(daily);
    const ticks = count(html, "page-views-xtick");
    expect(ticks, "a 90-day range does not print 90 labels").toBeLessThanOrEqual(6);
    expect(ticks, "but it is still labelled").toBeGreaterThan(1);
  });

  it("draws a single day as a dot", () => {
    const html = render([pt("2026-07-01", 7)]);
    expect(count(html, "page-views-single-dot"), "expected one dot per series").toBe(3);
    expect(count(html, "page-views-chart"), "chart not rendered").toBeGreaterThan(0);
    expect(count(html, "page-views-chart-empty"), "empty state shown").toBe(0);
  });

  it("shows the empty state for no data", () => {
    const html = render([]);
    expect(count(html, "page-views-chart-empty"), "empty state missing").toBe(1);
    expect(count(html, "page-views-single-dot"), "unexpected dot").toBe(0);
  });
});
