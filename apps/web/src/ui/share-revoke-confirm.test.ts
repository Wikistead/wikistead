// @vitest-environment happy-dom
// The revoke confirm is a second Radix Dialog nested in ShareDialog's JSX. Both portal to body, so
// confirming still revokes the link.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ canonicalOrigin: null, token: "" }) }));
vi.mock("./toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));

type ShareResource = { type: "page" | "space"; id: string };
const revokeCalls: { id: string; resource: ShareResource }[] = [];

vi.mock("../data/queries", () => ({
  useShareLinks: () => ({ isLoading: false, isError: false, data: [{ id: "LINK1", capability: "view", expiresAt: null }] }),
  useCreateShareLink: () => ({ isPending: false, mutate: () => {} }),
  useEntitlements: () => ({ data: undefined, isLoading: false, isError: false }),
  // An unloaded page renders no member sections, keeping this on guest links.
  usePage: () => ({ data: undefined }),
  useRevokeShareLink: () => ({
    isPending: false,
    // records the mutation's arguments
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

describe("the stacked revoke confirm", () => {
  it("trash icon then confirm revokes that link", () => {
    act(() => {
      root = createRoot(host);
      root.render(createElement(ShareDialog, { pageId: "p1", onClose: () => {} }));
    });

    // DialogContent portals to document.body, outside `host`.
    const trash = document.body.querySelector<HTMLButtonElement>('[data-testid="revoke-link"]');
    expect(trash, "the revoke trash icon must render for the active link").not.toBeNull();
    act(() => { trash!.click(); });

    expect(revokeCalls, "the trash click alone must not apply the mutation yet").toEqual([]);

    // ConfirmDialog is a second Dialog root written inside ShareDialog's DialogContent.
    const confirm = document.body.querySelector<HTMLButtonElement>('[data-testid="revoke-link-confirm"]');
    expect(confirm, "the stacked confirm button must render once the trash icon was clicked").not.toBeNull();
    act(() => { confirm!.click(); });

    expect(
      revokeCalls,
      "the confirm click must apply the revoke mutation for the clicked link, not just close the dialog",
    ).toEqual([{ id: "LINK1", resource: { type: "page", id: "p1" } }]);
  });
});
