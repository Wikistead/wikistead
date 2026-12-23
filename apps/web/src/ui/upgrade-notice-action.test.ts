// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o ? `${k}${JSON.stringify(o)}` : k), i18n: { language: "en" } }),
}));
let surfaces: string[] | undefined = ["billing"];
let requiredPlans: Record<string, string> = { analytics: "team", scim: "team" };
vi.mock("../data/queries", () => ({
  useAdminSurfaces: () => ({ data: surfaces }),
  useEntitlements: () => ({ data: { branding: false, requiredPlans } }),
}));
const { UpgradeNotice } = await import("./UpgradeNotice");
const { AnalyticsUpsell } = await import("./AnalyticsUpsell");

let host: HTMLDivElement; let root: Root;
afterEach(() => { act(() => root.unmount()); host.remove(); surfaces = ["billing"]; requiredPlans = { analytics: "team", scim: "team" }; });
const mount = (el: ReturnType<typeof createElement>) => {
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  act(() => root.render(createElement(MemoryRouter, null, el)));
};
const q = (id: string) => host.querySelector(`[data-testid="${id}"]`);

describe("UpgradeNotice ends with a way to act", () => {
  it("a billing manager gets a link to /admin/billing, and the plan is named", () => {
    mount(createElement(UpgradeNotice, { kind: "entitlement", isAdmin: true, testId: "n", lever: "scim" }));
    const a = q("n-action") as HTMLAnchorElement;
    expect(a.tagName).toBe("A");
    expect(a.getAttribute("href")).toBe("/admin/billing");
    expect(q("n-plan")?.textContent).toContain('"plan":"billing.plan_team"');
  });
  it("anybody else is told to ask an administrator (no link)", () => {
    surfaces = ["api"];
    mount(createElement(UpgradeNotice, { kind: "entitlement", isAdmin: true, testId: "n" }));
    expect(q("n-action")?.tagName).toBe("SPAN");
    expect(q("n-action")?.textContent).toBe("upgrade.askAdmin");
  });
  it("still nothing for an authz loss", () => {
    mount(createElement(UpgradeNotice, { kind: "authz", isAdmin: true, testId: "n" }));
    expect(q("n")).toBeNull();
  });
});

describe("the analytics upsell names the plan", () => {
  it("names Business from requiredPlans", () => {
    mount(createElement(AnalyticsUpsell, { testId: "u" }));
    expect(q("u")?.textContent).toContain('pageAnalytics.upsellPlan{"plan":"billing.plan_team"}');
    expect(q("u-action")?.getAttribute("href")).toBe("/admin/billing");
  });
  it("names no plan when none is given", () => {
    requiredPlans = {};
    mount(createElement(AnalyticsUpsell, { testId: "u" }));
    expect(q("u")?.textContent).toContain("pageAnalytics.upsell");
    expect(q("u")?.textContent).not.toContain("upsellPlan");
  });
  it("the Japanese fallback does not say 有料プラン", async () => {
    const ja = (await import("../i18n/locales/ja.json")).default as { pageAnalytics: Record<string, string> };
    expect(ja.pageAnalytics.upsell).not.toMatch(/有料プラン/);
    expect(ja.pageAnalytics.upsellPlan).toContain("{{plan}}");
  });
});
