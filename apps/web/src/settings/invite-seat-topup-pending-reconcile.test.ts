// @vitest-environment happy-dom
// `InviteSeatTopUp`'s headline uses the pending-aware copy (naming both the pending count and the total
// shortfall) exactly when invites are already pending, and the plain total otherwise.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { lookup } from "../test/catalog";

const bundles = Object.fromEntries(["en"].map((l) =>
  [l, JSON.parse(readFileSync(resolve(import.meta.dirname, "../i18n/locales", `${l}.json`), "utf8"))]));
const copy = (key: string): string => lookup(bundles.en, key) as string;

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (k: string, v?: Record<string, unknown>) => {
      const count = v?.count as number | undefined;
      const suffixed = count != null ? `${k}_${count === 1 ? "one" : "other"}` : k;
      const resolved = copy(suffixed) ?? copy(k) ?? k;
      return resolved.replace(/\{\{(\w+)\}\}/g, (_m, n) => String(v?.[n] ?? ""));
    },
    i18n: { language: "en" },
  }),
}));

vi.mock("../data/queries", () => ({
  useSeatsPreview: () => ({ isPending: false, mutate: () => {} }),
}));

const { InviteSeatTopUp } = await import("./InviteSeatTopUp");

let host: HTMLDivElement;
let root: Root;

function render(props: { disabled: boolean; pendingInvitesCount: number }) {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host);
    // Different numbers, so swapping the total and the pending count would show up.
    root.render(createElement(MemoryRouter, null, createElement(InviteSeatTopUp, {
      neededQuantity: 8, shortfall: 3, sending: false, onConfirmed: vi.fn(), onCancel: vi.fn(), ...props,
    })));
  });
  return host;
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

describe("InviteSeatTopUp picks the reconciling copy exactly when invites are already pending", () => {
  it("shows the plain total as the headline when pendingInvitesCount=0", () => {
    const el = render({ disabled: false, pendingInvitesCount: 0 });
    const title = el.querySelector('[data-testid="invite-seats-start"]')!.textContent!;
    expect(title).toContain(copy("members.inviteSeatsNeeded_other").replace("{{count}}", "3"));
    expect(title, "not the pending-aware copy").not.toContain("Including");
  });

  it("names the pending count and the total in the headline when pendingInvitesCount=2", () => {
    const el = render({ disabled: false, pendingInvitesCount: 2 });
    const title = el.querySelector('[data-testid="invite-seats-start"]')!.textContent!;
    const expected = copy("members.inviteSeatsNeededWithPending_other")
      .replace("{{pending}}", "2").replace("{{count}}", "3");
    expect(title).toContain(expected);
  });

  it("reconciles the no-recipient headline too with 2 pending", () => {
    const el = render({ disabled: true, pendingInvitesCount: 2 });
    const title = el.querySelector('[data-testid="invite-seats-pending-email"]')!.textContent!;
    const expected = copy("members.inviteSeatsNeededNoRecipientWithPending_other")
      .replace("{{pending}}", "2").replace("{{count}}", "3");
    expect(title).toContain(expected);
  });

  it("pendingInvitesCount=0, disabled (no recipient yet): stays the plain no-recipient wording", () => {
    const el = render({ disabled: true, pendingInvitesCount: 0 });
    const title = el.querySelector('[data-testid="invite-seats-pending-email"]')!.textContent!;
    expect(title).toContain(copy("members.inviteSeatsNeededNoRecipient_other").replace("{{count}}", "3"));
    expect(title).not.toContain("Including");
  });
});
