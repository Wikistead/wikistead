// @vitest-environment happy-dom
// When seats are full and cannot be bought, the invite button is hidden and an explanation shown.
// Decided from seat data (cap, billable count, purchased seats). The plan name is not consulted.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { inviteAvailability } from "./invite-seat-shortfall";

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o ? `${k}${JSON.stringify(o)}` : k), i18n: { language: "en" } }),
}));
vi.mock("../data/queries", () => ({ useAdminSurfaces: () => ({ data: ["billing"] }) }));

const { InviteButton, InviteSeatsFull } = await import("./InviteEntry");
const { MemoryRouter } = await import("react-router-dom");

describe("inviteAvailability", () => {
  it("is full on a single-seat plan with the seat taken", () => {
    expect(inviteAvailability({ seatQuantity: null, billableMemberCount: 1 }, 1)).toEqual({ kind: "full", cap: 1 });
  });
  it("is open with an unlimited cap", () => {
    expect(inviteAvailability({ seatQuantity: null, billableMemberCount: 7 }, null)).toEqual({ kind: "open" });
  });
  it("is open with a free seat under a finite cap", () => {
    expect(inviteAvailability({ seatQuantity: null, billableMemberCount: 2 }, 5)).toEqual({ kind: "open" });
  });
  it("is open when seats can be purchased", () => {
    expect(inviteAvailability({ seatQuantity: 3, billableMemberCount: 3 }, 3)).toEqual({ kind: "open" });
  });
  it("is open without billing or with unknown figures", () => {
    expect(inviteAvailability(null, 1)).toEqual({ kind: "open" });
    expect(inviteAvailability({ seatQuantity: null, billableMemberCount: null }, 1)).toEqual({ kind: "open" });
    expect(inviteAvailability({ seatQuantity: null, billableMemberCount: 1 }, undefined)).toEqual({ kind: "open" });
  });
});

let host: HTMLDivElement | undefined; let root: Root | undefined;
afterEach(() => { if (root) act(() => root!.unmount()); host?.remove(); root = undefined; host = undefined; });
const mount = (full: boolean) => {
  const h = document.createElement("div"); document.body.appendChild(h); const r = createRoot(h);
  host = h; root = r;
  act(() => r.render(createElement(InviteButton, { full, onOpen: () => {} })));
  return h;
};

describe("InviteButton", () => {
  it("is hidden on a full single-seat plan", () => {
    const h = mount(inviteAvailability({ seatQuantity: null, billableMemberCount: 1 }, 1).kind === "full");
    expect(h.querySelector('[data-testid="invite-open"]')).toBeNull();
  });
  it("is shown when a seat is free", () => {
    const h = mount(inviteAvailability({ seatQuantity: null, billableMemberCount: 4 }, null).kind === "full");
    expect(h.querySelector('[data-testid="invite-open"]')).not.toBeNull();
  });
});

describe("InviteSeatsFull", () => {
  const render = (props: Record<string, unknown>) => {
    const h = document.createElement("div"); document.body.appendChild(h); const r = createRoot(h);
    host = h; root = r;
    act(() => r.render(createElement(MemoryRouter, null, createElement(InviteSeatsFull, props as never))));
    return h;
  };
  it("explains the one-person plan, share links and the upgrade on Free", () => {
    const h = render({ cap: 1, plan: "pro", heldAtFloor: false, billingCustomer: false });
    expect(h.textContent).toContain("members.seatsFullSoloTitle");
    expect(h.querySelector('[data-testid="invite-seats-full-guide"]')?.getAttribute("href")).toMatch(/\/guides\/share-links\/$/);
    expect(h.textContent).toContain('members.seatsFullNeedsPlan{"plan":"billing.plan_pro"}');
    expect(h.querySelector('[data-testid="invite-seats-full-action"]')?.getAttribute("href")).toBe("/admin/billing");
  });
  it("offers no purchase path or billing link without a billing customer", () => {
    const h = render({ cap: 1, plan: "team", heldAtFloor: true, billingCustomer: false });
    expect(h.textContent).toContain("members.seatsFullHeld");
    expect(h.querySelector('[data-testid="invite-seats-full-action"]')).toBeNull();
    expect(h.querySelector('[data-testid="invite-seats-full-billing"]')).toBeNull();
    expect(h.textContent).not.toContain("seatsFullNeedsPlan");
  });
  it("links to billing when there is a billing customer", () => {
    const h = render({ cap: 1, plan: "team", heldAtFloor: true, billingCustomer: true });
    expect(h.querySelector('[data-testid="invite-seats-full-billing"]')?.getAttribute("href")).toBe("/admin/billing");
    expect(h.querySelector('[data-testid="invite-seats-full-action"]')).toBeNull();
  });
});
