// @vitest-environment happy-dom
// The pending-removal banner can be dismissed for the session, reappears in a new session, and is gone
// once the removal resolves. Uses happy-dom's real sessionStorage. The mock returns `undefined` while
// loading, distinct from `false`.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

let pending: boolean | undefined;

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../data/queries", () => ({ usePendingRemovalNotice: () => ({ data: pending }) }));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ isAdmin: false }) }));

const { ScimPendingBanner } = await import("./ScimPendingBanner");

const DISMISSED_KEY = "scim-pending-banner-dismissed";

function render(): { container: HTMLDivElement; root: Root } {
  const container = document.createElement("div");
  let root!: Root;
  act(() => { root = createRoot(container); root.render(createElement(ScimPendingBanner)); });
  return { container, root };
}

beforeEach(() => {
  sessionStorage.clear();
  pending = true;
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("the pending-removal banner is dismissable, per-session", () => {
  it("renders nothing while the query is still loading (pending undefined)", () => {
    pending = undefined;
    const { container } = render();
    expect(container.querySelector('[data-testid="scim-pending-banner"]')).toBeNull();
  });

  it("renders nothing once the query resolves to no pending removal (false)", () => {
    pending = false;
    const { container } = render();
    expect(container.querySelector('[data-testid="scim-pending-banner"]')).toBeNull();
  });

  it("renders while pending, with a dismiss affordance", () => {
    const { container } = render();
    expect(container.querySelector('[data-testid="scim-pending-banner"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="scim-pending-banner-dismiss"]'), "no close button to dismiss with").not.toBeNull();
  });

  it("hides the banner on dismiss and records it in sessionStorage", () => {
    const { container, root } = render();
    const btn = container.querySelector('[data-testid="scim-pending-banner-dismiss"]')!;
    act(() => { btn.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(container.querySelector('[data-testid="scim-pending-banner"]'), "dismissing must hide it").toBeNull();
    expect(sessionStorage.getItem(DISMISSED_KEY)).toBe("1");
    act(() => { root.unmount(); });
  });

  it("stays hidden on a new mount in the same session", () => {
    sessionStorage.setItem(DISMISSED_KEY, "1");
    const { container } = render();
    expect(container.querySelector('[data-testid="scim-pending-banner"]'), "stays dismissed within the session").toBeNull();
  });

  // After a reload the query is still loading. That must not clear the dismissal.
  it("stays hidden through a reload while the query loads and then confirms pending", () => {
    sessionStorage.setItem(DISMISSED_KEY, "1");
    pending = undefined; // the exact moment right after a reload, before the query answers
    const { container, root } = render();
    expect(container.querySelector('[data-testid="scim-pending-banner"]'), "must not reappear while still loading").toBeNull();
    expect(sessionStorage.getItem(DISMISSED_KEY), "loading must not wipe the dismissal record").toBe("1");

    pending = true; // the query answers: still the same pending removal
    act(() => { root.render(createElement(ScimPendingBanner)); });
    expect(container.querySelector('[data-testid="scim-pending-banner"]'), "confirmed still-pending must not undo the earlier dismissal").toBeNull();
    expect(sessionStorage.getItem(DISMISSED_KEY)).toBe("1");
    act(() => { root.unmount(); });
  });

  it("shows again in a new session", () => {
    sessionStorage.setItem(DISMISSED_KEY, "1");
    sessionStorage.clear(); // a new session
    const { container } = render();
    expect(container.querySelector('[data-testid="scim-pending-banner"]'), "a new session must not inherit the old dismissal").not.toBeNull();
  });

  it("hides the banner and clears the dismissal once the removal resolves", () => {
    sessionStorage.setItem(DISMISSED_KEY, "1");
    pending = false; // resolved
    const { container } = render();
    expect(container.querySelector('[data-testid="scim-pending-banner"]')).toBeNull();
    expect(sessionStorage.getItem(DISMISSED_KEY), "a stale dismissal must not pre-suppress a later, unrelated pending state").toBeNull();
  });

  it("shows a later, new pending removal after dismiss and resolve", () => {
    const { container, root } = render();
    const btn = container.querySelector('[data-testid="scim-pending-banner-dismiss"]')!;
    act(() => { btn.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(container.querySelector('[data-testid="scim-pending-banner"]')).toBeNull();

    pending = false; // the first removal resolved
    act(() => { root.render(createElement(ScimPendingBanner)); });
    expect(sessionStorage.getItem(DISMISSED_KEY), "resolving must clear the old dismissal").toBeNull();

    pending = true; // an unrelated later pending state
    act(() => { root.render(createElement(ScimPendingBanner)); });
    expect(container.querySelector('[data-testid="scim-pending-banner"]'), "the old dismissal must not carry over to a new occurrence").not.toBeNull();
    act(() => { root.unmount(); });
  });
});
