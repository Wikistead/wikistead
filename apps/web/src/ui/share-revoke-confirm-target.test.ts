// @vitest-environment happy-dom
// With several share links, the revoke confirm names the clicked one (capability and expiry) and
// revokes that id.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import en from "../i18n/locales/en.json";

// Minimal interpolator over the shipped en.json.
type Tree = { [k: string]: string | Tree };
function lookup(key: string): string {
  const parts = key.split(".");
  let v: string | Tree = en as Tree;
  for (const p of parts) {
    if (typeof v === "string" || !(p in v)) return key;
    v = v[p];
  }
  return typeof v === "string" ? v : key;
}
function t(key: string, params?: Record<string, string>): string {
  const raw = lookup(key);
  if (!params) return raw;
  return raw.replace(/\{\{(\w+)\}\}/g, (_, k: string) => params[k] ?? "");
}

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t, i18n: { language: "en" } }) }));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ canonicalOrigin: null, token: "" }) }));
vi.mock("./toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));

type ShareResource = { type: "page" | "space"; id: string };
const revokeCalls: { id: string; resource: ShareResource }[] = [];

const VIEW_LINK = { id: "LINK-VIEW", capability: "view" as const, expiresAt: null };
const EDIT_LINK = { id: "LINK-EDIT", capability: "edit" as const, expiresAt: "2026-12-25T10:00:00.000Z" };

vi.mock("../data/queries", () => ({
  useShareLinks: () => ({ isLoading: false, isError: false, data: [VIEW_LINK, EDIT_LINK] }),
  useCreateShareLink: () => ({ isPending: false, mutate: () => {} }),
  useEntitlements: () => ({ data: undefined, isLoading: false, isError: false }),
  // An unloaded page renders no member sections, keeping this on guest links.
  usePage: () => ({ data: undefined }),
  useRevokeShareLink: () => ({
    isPending: false,
    mutate: (arg: { id: string; resource: ShareResource }) => { revokeCalls.push(arg); },
  }),
}));

const { ShareDialog } = await import("./ShareDialog");

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  revokeCalls.length = 0;
  host = document.createElement("div");
  document.body.appendChild(host);
});

afterEach(() => {
  act(() => root?.unmount());
  host.remove();
});

describe("the revoke confirm names the specific link", () => {
  it("the confirm names the clicked link and revokes only that one", () => {
    act(() => {
      root = createRoot(host);
      root.render(createElement(ShareDialog, { pageId: "p1", onClose: () => {} }));
    });

    const trashButtons = document.body.querySelectorAll<HTMLButtonElement>('[data-testid="revoke-link"]');
    expect(trashButtons.length, "both links must render a revoke trigger").toBe(2);

    // First row: the never-expiring view link.
    act(() => { trashButtons[0]!.click(); });
    let message = document.body.querySelector<HTMLElement>('[data-testid="confirm-message"]')?.textContent ?? "";
    expect(message, "must name the VIEW capability").toContain("View");
    expect(message, "must name that it never expires").toContain("never expires");
    expect(message, "must not accidentally name the other link's capability").not.toContain("Edit");

    // Clicking the second (edit, expiring) link while the first confirm is open retargets the confirm.
    act(() => { trashButtons[1]!.click(); });
    message = document.body.querySelector<HTMLElement>('[data-testid="confirm-message"]')?.textContent ?? "";
    expect(message, "must name the edit capability once the edit link's trash icon was clicked").toContain("Edit");
    expect(message, "an expiring link must not read as never-expiring").not.toContain("never expires");
    expect(message, "must not still read as the view link").not.toContain("View link");

    // confirming revokes the edit link, the last one clicked
    const confirmBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="revoke-link-confirm"]');
    act(() => { confirmBtn!.click(); });
    expect(revokeCalls, "the mutation must target the link whose trash icon was clicked, not the other one").toEqual([
      { id: "LINK-EDIT", resource: { type: "page", id: "p1" } },
    ]);
  });
});
