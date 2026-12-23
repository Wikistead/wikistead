// @vitest-environment happy-dom
// InviteSeatTopUp previews the seat cost when inviting. Seats are charged when the invitee accepts.
// Starting opens the confirmation and fetches the preview. Confirming only sends the invite.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { apiErrorFrom } from "../data/apiClient";
import { lookup } from "../test/catalog";

const bundles = Object.fromEntries(["en", "ja"].map((l) =>
  [l, JSON.parse(readFileSync(resolve(import.meta.dirname, "../i18n/locales", `${l}.json`), "utf8"))]));
let lang = "en";
const copy = (key: string): string => lookup(bundles[lang], key) as string;

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (k: string | string[], v?: Record<string, unknown>) => {
      const key = Array.isArray(k) ? (k.find((c) => copy(c) != null) ?? k[k.length - 1]!) : k;
      const count = v?.count as number | undefined;
      const suffixed = count != null ? `${key}_${count === 1 ? "one" : "other"}` : key;
      const resolved = copy(suffixed) ?? copy(key) ?? key;
      return resolved.replace(/\{\{(\w+)\}\}/g, (_m, n) => String(v?.[n] ?? ""));
    },
    i18n: { language: lang },
  }),
}));

let previewImpl: (arg: { quantity: number }, opts: { onSuccess?: (r: unknown) => void; onError?: (e: unknown) => void }) => void;
const previewCalls: { quantity: number }[] = [];

// `useChangeSeats` is deliberately not mocked: the component must not use it.
vi.mock("../data/queries", () => ({
  useSeatsPreview: () => ({ isPending: false, mutate: (arg: { quantity: number }, opts: never) => { previewCalls.push(arg); previewImpl(arg, opts); } }),
}));

const { InviteSeatTopUp } = await import("./InviteSeatTopUp");

let host: HTMLDivElement;
let root: Root;

function render(props: { neededQuantity: number; shortfall: number; disabled: boolean; onConfirmed: () => void; onCancel: () => void }) {
  host = document.createElement("div");
  document.body.appendChild(host);
  // MemoryRouter for the billing link in the failure state.
  act(() => { root = createRoot(host); root.render(createElement(MemoryRouter, null, createElement(InviteSeatTopUp, { ...props, sending: false, pendingInvitesCount: 0 }))); });
  return host;
}

// Opens the confirmation and fires the preview.
function startConfirm(el: HTMLElement) {
  act(() => { (el.querySelector('[data-testid="invite-seats-add-start"]') as HTMLButtonElement).click(); });
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  previewCalls.length = 0;
  lang = "en";
});

describe("InviteSeatTopUp", () => {
  it("shows no amount and fetches no preview before the button is pressed", () => {
    previewImpl = () => { throw new Error("must not fire before invite-seats-add-start is pressed"); };

    const el = render({ neededQuantity: 6, shortfall: 1, disabled: false, onConfirmed: vi.fn(), onCancel: vi.fn() });

    expect(el.querySelector('[data-testid="invite-seats-start"]'), "the quiet shortfall notice + button must render").toBeTruthy();
    expect(el.querySelector('[data-testid="invite-seats-add-start"]'), "the trigger button must render").toBeTruthy();
    expect(el.querySelector('[data-testid="invite-seats-needed"]'), "no money panel until the button is pressed").toBeNull();
    expect(el.querySelector('[data-testid="invite-seats-amount"]')).toBeNull();
  });

  it("shows the per-seat monthly amount added on join", () => {
    previewImpl = (_arg, opts) => opts.onSuccess?.({
      quantity: 6, previousQuantity: 5, activeMemberCount: 5, trial: false,
      immediateAmount: 500, currency: "usd", newRecurringAmount: 3000, interval: "month",
    });

    const onConfirmed = vi.fn();
    const el = render({ neededQuantity: 6, shortfall: 1, disabled: false, onConfirmed, onCancel: vi.fn() });
    startConfirm(el);

    const needed = el.querySelector('[data-testid="invite-seats-needed"]');
    expect(needed, "shortfall banner").toBeTruthy();
    expect(needed!.textContent).toContain(copy("members.inviteSeatsNeeded_one").replace("{{count}}", "1"));
    // 3000 / 6 = $5.00 per seat per month. The billing screen's immediate-charge copy does not apply here.
    expect(el.querySelector('[data-testid="invite-seats-amount"]')!.textContent).toBe(
      copy("members.inviteSeatsWillBeAddedOnJoin").replace("{{amount}}", "$5.00"),
    );
    expect(onConfirmed).not.toHaveBeenCalled();
  });

  it("shows the trial note instead of an amount during a trial", () => {
    previewImpl = (_arg, opts) => opts.onSuccess?.({
      quantity: 6, previousQuantity: 5, activeMemberCount: 5, trial: true,
      immediateAmount: 0, currency: "usd", newRecurringAmount: 3000, interval: "month",
    });

    const el = render({ neededQuantity: 6, shortfall: 1, disabled: false, onConfirmed: vi.fn(), onCancel: vi.fn() });
    startConfirm(el);

    expect(el.querySelector('[data-testid="invite-seats-amount"]'), "no per-seat line during a trial").toBeNull();
    expect(el.querySelector('[data-testid="invite-seats-needed"]')!.textContent).toContain(copy("billing.seatsChangeTrialNote"));
  });

  it("calls onConfirmed on confirm without a billing call", () => {
    previewImpl = (_arg, opts) => opts.onSuccess?.({
      quantity: 6, previousQuantity: 5, activeMemberCount: 5, trial: false,
      immediateAmount: 500, currency: "usd", newRecurringAmount: 3000, interval: "month",
    });

    const onConfirmed = vi.fn();
    const el = render({ neededQuantity: 6, shortfall: 1, disabled: false, onConfirmed, onCancel: vi.fn() });
    startConfirm(el);

    expect(onConfirmed).not.toHaveBeenCalled();
    act(() => { (el.querySelector('[data-testid="invite-seats-add-confirm"]') as HTMLButtonElement).click(); });

    expect(onConfirmed, "onConfirmed fires synchronously").toHaveBeenCalledTimes(1);
  });

  it("enables confirm once the preview has loaded", () => {
    previewImpl = (_arg, opts) => opts.onSuccess?.({
      quantity: 6, previousQuantity: 5, activeMemberCount: 5, trial: false,
      immediateAmount: 500, currency: "usd", newRecurringAmount: 3000, interval: "month",
    });
    const onConfirmed = vi.fn();
    const el = render({ neededQuantity: 6, shortfall: 1, disabled: false, onConfirmed, onCancel: vi.fn() });
    startConfirm(el);
    act(() => { (el.querySelector('[data-testid="invite-seats-add-confirm"]') as HTMLButtonElement).click(); });
    expect(onConfirmed).toHaveBeenCalledTimes(1);
    expect(el.querySelector('[data-testid="invite-seats-add-failed"]')).toBeNull();
  });

  it("shows the retry notice, not a seat-floor banner, when the preview fails", () => {
    previewImpl = (_arg, opts) => opts.onError?.(apiErrorFrom(500, "/billing/seats/preview", { error: "Internal Server Error", message: "billing API is down" }));

    const el = render({ neededQuantity: 6, shortfall: 1, disabled: false, onConfirmed: vi.fn(), onCancel: vi.fn() });
    startConfirm(el);

    expect(el.querySelector('[data-testid="invite-seats-preview-failed"]')).toBeTruthy();
    expect(el.querySelector('[data-testid="invite-seats-floor-error"]'), "no floor-error UI exists in this component").toBeNull();
    expect(el.querySelector('[data-testid="invite-seats-needed"]')).toBeNull();
  });

  it("calls onCancel and collapses the confirmation on cancel", () => {
    previewImpl = (_arg, opts) => opts.onSuccess?.({
      quantity: 6, previousQuantity: 5, activeMemberCount: 5, trial: false,
      immediateAmount: 500, currency: "usd", newRecurringAmount: 3000, interval: "month",
    });

    const onCancel = vi.fn();
    const el = render({ neededQuantity: 6, shortfall: 1, disabled: false, onConfirmed: vi.fn(), onCancel });
    startConfirm(el);
    act(() => { (el.querySelector('[data-testid="invite-seats-add-cancel"]') as HTMLButtonElement).click(); });

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(el.querySelector('[data-testid="invite-seats-needed"]'), "the cost panel closes").toBeNull();
  });

  it("renders the Japanese copy with count interpolation", () => {
    lang = "ja";
    previewImpl = (_arg, opts) => opts.onSuccess?.({
      quantity: 7, previousQuantity: 5, activeMemberCount: 5, trial: false,
      immediateAmount: 1000, currency: "usd", newRecurringAmount: 4000, interval: "month",
    });

    const el = render({ neededQuantity: 7, shortfall: 2, disabled: false, onConfirmed: vi.fn(), onCancel: vi.fn() });
    expect(el.querySelector('[data-testid="invite-seats-add-start"]')!.textContent).toBe("金額を確認して招待する");
    startConfirm(el);
    expect(el.querySelector('[data-testid="invite-seats-needed"]')!.textContent).toContain("あと 2 席必要です");
    // 4000 / 7 rounds to 571 minor units = $5.71.
    expect(el.querySelector('[data-testid="invite-seats-amount"]')!.textContent).toBe("参加した時点で 1 席ぶん（$5.71/月）が追加されます。");
    expect(el.querySelector('[data-testid="invite-seats-add-confirm"]')!.textContent).toBe("確定して招待する");
  });
});
