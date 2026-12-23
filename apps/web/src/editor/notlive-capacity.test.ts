// @vitest-environment happy-dom
//
// Like `read-only`, `at-capacity` bypasses both the unsent-changes gate and the grace period, so a
// refusal on a fresh connection with nothing typed is shown at once.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useNotLiveToast, GRACE_MS, toastReason } from "./useNotLiveToast";
import { notify } from "../ui/toast";
import type { NotLiveReason } from "./liveness";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../ui/toast", () => ({ notify: { persistent: vi.fn(), dismiss: vi.fn() } }));

function Harness({ live, reason, unsynced }: { live: boolean; reason: NotLiveReason | null; unsynced: boolean }) {
  useNotLiveToast("notlive:cap", toastReason({ canEdit: true, reason, unsynced }), live);
  return null;
}

let root: Root;
beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  const host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host); });
});
afterEach(() => { act(() => root.unmount()); vi.useRealTimers(); });

const render = (live: boolean, reason: NotLiveReason | null, unsynced: boolean) =>
  act(() => { root.render(createElement(Harness, { live, reason, unsynced })); });

describe("lets at-capacity bypass the unsent-changes gate in toastReason()", () => {
  it("surfaces at-capacity on a fresh connection with nothing unsynced", () => {
    expect(toastReason({ canEdit: true, reason: "at-capacity", unsynced: false })).toBe("at-capacity");
  });
  it("surfaces it when there are unsent changes", () => {
    expect(toastReason({ canEdit: true, reason: "at-capacity", unsynced: true })).toBe("at-capacity");
  });
  it("shows nothing on a view-only surface", () => {
    expect(toastReason({ canEdit: false, reason: "at-capacity", unsynced: false })).toBeNull();
  });
});

describe("announces at-capacity at once in useNotLiveToast", () => {
  it("fires immediately on a new connection, before the grace period", () => {
    render(false, "at-capacity", false); // never live, nothing typed
    expect(notify.persistent, "must not wait for GRACE_MS").toHaveBeenCalledWith(
      "notlive:cap", "collab.notSaving.atCapacityTitle", "collab.notSaving.atCapacity",
    );
    act(() => { vi.advanceTimersByTime(GRACE_MS * 2); });
    expect(notify.persistent).toHaveBeenCalledTimes(1); // no re-fire, no delayed second call
  });

  it("uses its own title", () => {
    render(false, "at-capacity", false);
    const [, title, body] = (notify.persistent as unknown as { mock: { calls: unknown[][] } }).mock.calls[0] as [string, string, string];
    expect(title).toBe("collab.notSaving.atCapacityTitle");
    expect(body).toBe("collab.notSaving.atCapacity");
  });
});
