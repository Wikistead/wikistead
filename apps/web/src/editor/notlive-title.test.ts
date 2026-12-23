// @vitest-environment happy-dom
//
// The not-live toast uses its own title for `read-only`: it is announced before any edit exists, so
// the shared "your changes are not being saved" title would be wrong. Renders the real hook.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import type { NotLiveReason } from "./liveness";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

const persistent = vi.fn();
const dismiss = vi.fn();
vi.mock("../ui/toast", () => ({
  notify: { persistent: (...a: unknown[]) => persistent(...a), dismiss: (...a: unknown[]) => dismiss(...a) },
}));

const { useNotLiveToast, GRACE_MS } = await import("./useNotLiveToast");

// These surfaces have never been live, so the grace period applies to every reason except
// read-only. Advance past GRACE_MS so both paths show.
async function mount(reason: NotLiveReason) {
  const root = createRoot(document.createElement("div"));
  const Probe = () => { useNotLiveToast("notlive:x", reason); return null; };
  await act(async () => { root.render(createElement(Probe)); });
  await act(async () => { vi.advanceTimersByTime(GRACE_MS); });
  return { unmount: () => act(async () => { root.unmount(); }) };
}

describe("the not-live toast's title", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    persistent.mockClear();
    dismiss.mockClear();
  });
  afterEach(() => { vi.useRealTimers(); });

  it("does not use the not-saved title for read-only", async () => {
    const { unmount } = await mount("read-only");
    expect(persistent).toHaveBeenCalledTimes(1);
    const [, title, body] = persistent.mock.calls[0] as [string, string, string];
    expect(title, "read-only should be about edit rights, not unsaved content")
      .toBe("collab.notSaving.readOnlyTitle");
    expect(body).toBe("collab.notSaving.readOnly");
    await unmount();
  });

  it("keeps the shared title for every other reason", async () => {
    for (const reason of ["connecting", "unauthenticated", "syncing"] as const) {
      persistent.mockClear();
      const { unmount } = await mount(reason);
      expect(persistent.mock.calls[0][1], `${reason} is a waiting state, and content is at risk`)
        .toBe("collab.notSaving.title");
      await unmount();
    }
  });
});
