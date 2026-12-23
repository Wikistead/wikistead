// @vitest-environment happy-dom
// InviteSeatTopUp states while seats are short: no email yet, preview loading, preview failed, and
// preview loaded. Also covers the no-recipient title, which must not say "this person".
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
let previewPending = false;
const previewCalls: { quantity: number }[] = [];

vi.mock("../data/queries", () => ({
  useSeatsPreview: () => ({
    isPending: previewPending,
    mutate: (arg: { quantity: number }, opts: never) => { previewCalls.push(arg); previewImpl(arg, opts); },
  }),
}));

const { InviteSeatTopUp } = await import("./InviteSeatTopUp");

let host: HTMLDivElement;
let root: Root;

function render(props: { neededQuantity: number; shortfall: number; disabled: boolean; onConfirmed: () => void; onCancel: () => void }) {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host);
    // `sending` and `pendingInvitesCount` are covered by other tests.
    root.render(createElement(MemoryRouter, null, createElement(InviteSeatTopUp, { ...props, sending: false, pendingInvitesCount: 0 })));
  });
  return host;
}

function startConfirm(el: HTMLElement) {
  act(() => { (el.querySelector('[data-testid="invite-seats-add-start"]') as HTMLButtonElement).click(); });
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  previewCalls.length = 0;
  previewPending = false;
  lang = "en";
});

describe("InviteSeatTopUp while seats are short", () => {
  it("shows the shortfall notice before an email is entered", () => {
    previewImpl = () => { throw new Error("must not fire the preview before an email is entered"); };

    const el = render({ neededQuantity: 6, shortfall: 1, disabled: true, onConfirmed: vi.fn(), onCancel: vi.fn() });

    expect(previewCalls, "no preview before an email is entered").toEqual([]);
    const pending = el.querySelector('[data-testid="invite-seats-pending-email"]');
    expect(pending, "pending-email notice").toBeTruthy();
    expect(pending!.textContent).toContain(copy("members.inviteSeatsPendingEmail"));
    expect(el.querySelector('[data-testid="invite-seats-needed"]')).toBeNull();
    expect(el.querySelector('[data-testid="invite-seats-preview-loading"]')).toBeNull();
    expect(el.querySelector('[data-testid="invite-seats-preview-failed"]')).toBeNull();
  });

  it("shows a loading notice while the preview is in flight", () => {
    previewPending = true;
    previewImpl = () => {}; // never resolves

    const el = render({ neededQuantity: 6, shortfall: 1, disabled: false, onConfirmed: vi.fn(), onCancel: vi.fn() });
    expect(previewCalls, "no preview before the button is pressed").toEqual([]);
    startConfirm(el);

    expect(previewCalls).toEqual([{ quantity: 6 }]);
    const loading = el.querySelector('[data-testid="invite-seats-preview-loading"]');
    expect(loading, "loading notice").toBeTruthy();
    expect(loading!.textContent).toContain(copy("members.inviteSeatsPreviewLoading"));
    expect(el.querySelector('[data-testid="invite-seats-needed"]')).toBeNull();
    expect(el.querySelector('[data-testid="invite-seats-pending-email"]')).toBeNull();
  });

  it("shows the failure with retry and a billing link when the preview fails", () => {
    previewImpl = (_arg, opts) => opts.onError?.(apiErrorFrom(500, "/billing/seats/preview", { error: "Internal Server Error", message: "billing API is down" }));

    const el = render({ neededQuantity: 6, shortfall: 1, disabled: false, onConfirmed: vi.fn(), onCancel: vi.fn() });
    startConfirm(el);

    const failed = el.querySelector('[data-testid="invite-seats-preview-failed"]');
    expect(failed, "failure notice").toBeTruthy();
    expect(failed!.textContent).toContain(copy("members.inviteSeatsPreviewFailedTitle"));
    expect(failed!.textContent).toContain(copy("members.inviteSeatsPreviewFailed"));
    expect(el.querySelector('[data-testid="invite-seats-preview-retry"]'), "retry button").toBeTruthy();
    expect(el.querySelector('[data-testid="invite-seats-preview-billing-link"]'), "billing link").toBeTruthy();
  });

  it("retries the preview and clears the failure on success", () => {
    let attempt = 0;
    previewImpl = (_arg, opts) => {
      attempt += 1;
      if (attempt === 1) {
        opts.onError?.(apiErrorFrom(500, "/billing/seats/preview", { error: "Internal Server Error", message: "down" }));
      } else {
        opts.onSuccess?.({
          quantity: 6, previousQuantity: 5, activeMemberCount: 5, trial: false,
          immediateAmount: 500, currency: "usd", newRecurringAmount: 3000, interval: "month",
        });
      }
    };

    const el = render({ neededQuantity: 6, shortfall: 1, disabled: false, onConfirmed: vi.fn(), onCancel: vi.fn() });
    startConfirm(el);
    expect(el.querySelector('[data-testid="invite-seats-preview-failed"]')).toBeTruthy();

    act(() => { (el.querySelector('[data-testid="invite-seats-preview-retry"]') as HTMLButtonElement).click(); });

    expect(previewCalls).toEqual([{ quantity: 6 }, { quantity: 6 }]);
    expect(el.querySelector('[data-testid="invite-seats-preview-failed"]'), "the failure notice clears once the retry succeeds").toBeNull();
    expect(el.querySelector('[data-testid="invite-seats-needed"]')).toBeTruthy();
  });

  it("shows the amount after a successful preview", () => {
    previewImpl = (_arg, opts) => opts.onSuccess?.({
      quantity: 6, previousQuantity: 5, activeMemberCount: 5, trial: false,
      immediateAmount: 500, currency: "usd", newRecurringAmount: 3000, interval: "month",
    });

    const el = render({ neededQuantity: 6, shortfall: 1, disabled: false, onConfirmed: vi.fn(), onCancel: vi.fn() });
    startConfirm(el);

    expect(el.querySelector('[data-testid="invite-seats-amount"]')).toBeTruthy();
    expect(el.querySelector('[data-testid="invite-seats-pending-email"]')).toBeNull();
    expect(el.querySelector('[data-testid="invite-seats-preview-loading"]')).toBeNull();
    expect(el.querySelector('[data-testid="invite-seats-preview-failed"]')).toBeNull();
  });

  it("renders real Japanese copy for the three states", () => {
    lang = "ja";
    previewImpl = () => { throw new Error("must not fire before the button is pressed"); };
    const pendingEl = render({ neededQuantity: 6, shortfall: 1, disabled: true, onConfirmed: vi.fn(), onCancel: vi.fn() });
    expect(pendingEl.querySelector('[data-testid="invite-seats-pending-email"]')!.textContent)
      .toContain("招待にかかる金額が表示されます");
    act(() => { root.unmount(); });
    host.remove();

    previewImpl = (_arg, opts) => opts.onError?.(apiErrorFrom(500, "/billing/seats/preview", { error: "Internal Server Error", message: "down" }));
    const failedEl = render({ neededQuantity: 6, shortfall: 1, disabled: false, onConfirmed: vi.fn(), onCancel: vi.fn() });
    startConfirm(failedEl);
    expect(failedEl.querySelector('[data-testid="invite-seats-preview-failed"]')!.textContent)
      .toContain("席の価格を確認できませんでした");
  });
});

describe("shortfall title without a recipient", () => {
  it("uses the no-recipient title before an email is entered", () => {
    previewImpl = () => { throw new Error("must not fire before the button is pressed"); };

    const el = render({ neededQuantity: 6, shortfall: 1, disabled: true, onConfirmed: vi.fn(), onCancel: vi.fn() });
    const title = el.querySelector('[data-testid="invite-seats-pending-email"]')!.textContent!;
    expect(title).toContain(copy("members.inviteSeatsNeededNoRecipient_one").replace("{{count}}", "1"));
    expect(title, "does not say \"this person\"").not.toContain("this person");
  });

  it("says \"this person\" once an email is entered", () => {
    previewImpl = () => { throw new Error("preview must not fire until the button is pressed"); };

    const el = render({ neededQuantity: 6, shortfall: 1, disabled: false, onConfirmed: vi.fn(), onCancel: vi.fn() });
    const title = el.querySelector('[data-testid="invite-seats-start"]')!.textContent!;
    expect(title).toContain(copy("members.inviteSeatsNeeded_one").replace("{{count}}", "1"));
  });

  it("renders real Japanese copy for both title variants", () => {
    lang = "ja";
    previewImpl = () => { throw new Error("must not fire before the button is pressed"); };

    // shortfall: 2, because the mock `t` only resolves the exact plural suffix and ja has only `_other`.
    const noRecipient = render({ neededQuantity: 7, shortfall: 2, disabled: true, onConfirmed: vi.fn(), onCancel: vi.fn() });
    expect(noRecipient.querySelector('[data-testid="invite-seats-pending-email"]')!.textContent)
      .toContain("メンバーをもう 1 人招待するには");
    act(() => { root.unmount(); });
    host.remove();

    const named = render({ neededQuantity: 7, shortfall: 2, disabled: false, onConfirmed: vi.fn(), onCancel: vi.fn() });
    expect(named.querySelector('[data-testid="invite-seats-start"]')!.textContent).toContain("この人を招待するには");
  });
});
