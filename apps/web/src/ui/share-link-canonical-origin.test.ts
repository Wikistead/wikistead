// @vitest-environment happy-dom
// A copied share link uses the tenant's canonical origin (from /auth/me), so a custom-domain tenant
// does not get a second URL for the same page.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";

let canonicalOrigin: string | null = null;

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ canonicalOrigin, token: "" }) }));
vi.mock("../data/queries", () => ({
  useShareLinks: () => ({ isLoading: false, isError: false, data: [{ id: "LINK1", capability: "view", expiresAt: null }] }),
  useCreateShareLink: () => ({ isPending: false, mutate: () => {} }),
  useEntitlements: () => ({ data: undefined, isLoading: false, isError: false }),
  // The share dialog reads the page to decide whether the member sections render, and an
  // unloaded page renders none, which keeps this test on the guest-link section it is about.
  usePage: () => ({ data: undefined }),
  useRevokeShareLink: () => ({ isPending: false, mutate: () => {} }),
}));
vi.mock("./toast", () => ({ notify: {} }));

const { ShareDialog } = await import("./ShareDialog");

function shownUrl(): string | undefined {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => { root.render(createElement(ShareDialog, { pageId: "p1", onClose: () => {} })); });
  const input = document.body.querySelector<HTMLInputElement>('input[aria-label="shareDialog.shareUrl"]');
  const url = input?.value;
  act(() => root.unmount());
  host.remove();
  return url;
}

describe("ShareDialog link origin", () => {
  beforeEach(() => { document.body.innerHTML = ""; });

  it("uses the canonical origin whatever host was opened", () => {
    canonicalOrigin = "https://wiki.acme.example";
    expect(shownUrl()).toBe("https://wiki.acme.example/share/LINK1");
  });

  it("falls back to this host without a canonical origin", () => {
    canonicalOrigin = null;
    expect(shownUrl()).toBe(`${location.origin}/share/LINK1`);
  });
});
