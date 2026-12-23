// @vitest-environment happy-dom
// View-only users never join the collab room, so their status stays "connecting" for good.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

const persistent = vi.fn();
const dismiss = vi.fn();
vi.mock("../ui/toast", () => ({ notify: { persistent: (...a: unknown[]) => persistent(...a), dismiss: (...a: unknown[]) => dismiss(...a) } }));

const { useNotLiveToast, GRACE_MS } = await import("../editor/useNotLiveToast");

async function mount(id: string, reason: "connecting" | null) {
  const host = document.createElement("div");
  const root = createRoot(host);
  const Probe = () => { useNotLiveToast(id, reason); return null; };
  await act(async () => { root.render(createElement(Probe)); });
  return { unmount: () => act(async () => { root.unmount(); }) };
}

describe("the not-live toast is gated on edit capability", () => {
  beforeEach(() => {
    persistent.mockClear();
    dismiss.mockClear();
  });

  it("shows the toast to an edit-capable user stuck connecting", async () => {
    // Never connected yet, so the toast appears only after GRACE_MS.
    vi.useFakeTimers();
    try {
      const { unmount } = await mount("notlive:member:p1", "connecting");
      await act(async () => { vi.advanceTimersByTime(GRACE_MS); });
      expect(persistent, "edit-capable user should be warned").toHaveBeenCalledTimes(1);
      expect(persistent.mock.calls[0][0]).toBe("notlive:member:p1");
      await unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not show the toast to a view-only user", async () => {
    // The call site passes `null` instead of the reason for view-only users.
    const { unmount } = await mount("notlive:member:p1", null);
    expect(persistent, "view-only user should not be warned").not.toHaveBeenCalled();
    await unmount();
  });
});

// `toastReason` computes the value the call sites pass to the hook. That both call sites use it is
// checked in `editor/unsynced-latch.test.ts`.
const { toastReason } = await import("../editor/useNotLiveToast");

describe("toastReason", () => {
  it("returns null for view-only users regardless of unsent edits", () => {
    expect(toastReason({ canEdit: false, reason: "connecting", unsynced: false })).toBeNull();
    expect(toastReason({ canEdit: false, reason: "connecting", unsynced: true })).toBeNull();
    expect(toastReason({ canEdit: false, reason: "read-only", unsynced: true })).toBeNull();
  });

  it("returns the reason for an edit-capable user with unsent edits", () => {
    expect(toastReason({ canEdit: true, reason: "connecting", unsynced: true })).toBe("connecting");
  });
});
