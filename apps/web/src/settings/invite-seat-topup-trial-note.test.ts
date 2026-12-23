// @vitest-environment happy-dom
// During a trial, InviteSeatTopUp shows the trial note instead of a "$0.00" charge line. The copy
// itself is covered in seats-trial-copy.test.ts.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { lookup } from "../test/catalog";

const en = JSON.parse(readFileSync(resolve(import.meta.dirname, "../i18n/locales/en.json"), "utf8"));
const copy = (key: string): string => lookup(en, key) as string;
const bareImmediateCharge = copy("billing.seatsChangeImmediateCharge").replace("{{amount}}", "$0.00");

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (k: string | string[], v?: Record<string, unknown>) => {
      const key = Array.isArray(k) ? (k.find((c) => copy(c) != null) ?? k[k.length - 1]!) : k;
      return (copy(key) ?? key).replace(/\{\{(\w+)\}\}/g, (_m, n) => String(v?.[n] ?? ""));
    },
    i18n: { language: "en" },
  }),
}));

let previewImpl: (arg: { quantity: number }, opts: { onSuccess?: (r: unknown) => void }) => void;

vi.mock("../data/queries", () => ({
  useSeatsPreview: () => ({ isPending: false, mutate: (arg: { quantity: number }, opts: never) => previewImpl(arg, opts as never) }),
  useChangeSeats: () => ({ isPending: false, mutate: vi.fn() }),
  useRedeemVoucher: () => ({ mutate: () => {}, isPending: false }),
}));

const { InviteSeatTopUp } = await import("./InviteSeatTopUp");

let host: HTMLDivElement;
let root: Root;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

describe("InviteSeatTopUp trial note", () => {
  it("shows the trial note instead of a $0.00 charge line", () => {
    previewImpl = (_arg, opts) => opts.onSuccess?.({
      quantity: 6, previousQuantity: 5, activeMemberCount: 5, trial: true,
      immediateAmount: 0, currency: "usd", newRecurringAmount: 3000, interval: "month",
    });

    host = document.createElement("div");
    document.body.appendChild(host);
    act(() => {
      root = createRoot(host);
      root.render(createElement(InviteSeatTopUp, { neededQuantity: 6, shortfall: 1, pendingInvitesCount: 0, disabled: false, sending: false, onConfirmed: vi.fn(), onCancel: vi.fn() }));
    });
    act(() => { (host.querySelector('[data-testid="invite-seats-add-start"]') as HTMLButtonElement).click(); });

    const panel = host.querySelector('[data-testid="invite-seats-needed"]')!;
    expect(panel.textContent).toContain(copy("billing.seatsChangeTrialNote"));
    expect(panel.textContent, "no $0.00 charge line").not.toContain(bareImmediateCharge);
    expect(host.querySelector('[data-testid="invite-seats-amount"]'), "no amount line").toBeNull();
  });
});
