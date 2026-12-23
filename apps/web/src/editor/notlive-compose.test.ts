// @vitest-environment happy-dom
//
// The not-live toast has two gates: a pre-live grace period and an unsent-edit gate. These tests
// check how they combine, starting from the `reason: null` that every page mounts with.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useNotLiveToast, GRACE_MS, toastReason } from "./useNotLiveToast";
import { notify } from "../ui/toast";
import type { NotLiveReason } from "./liveness";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../ui/toast", () => ({ notify: { persistent: vi.fn(), dismiss: vi.fn() } }));

/** The call sites' exact shape: the gate's answer, plus the connection's own liveness. */
function Harness({ live, reason, unsynced }: { live: boolean; reason: NotLiveReason | null; unsynced: boolean }) {
  useNotLiveToast("notlive:c", toastReason({ canEdit: true, reason, unsynced }), live);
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

describe("the grace period and the unsent-edit gate compose", () => {
  it("shows an unsent edit after a drop immediately", () => {
    // Live, then the socket drops and the user types: the toast appears at once.
    render(true, null, false); // working normally
    render(false, "connecting", true); // socket dropped, and they typed into it
    expect(notify.persistent, "an edit at risk after a healthy connection must be reported at once")
      .toHaveBeenCalledWith("notlive:c", "collab.notSaving.title", "collab.notSaving.connecting");
  });

  it("still applies the grace period before the first live connection", () => {
    // Start from `reason: null`, as every page does, so a latch on null would be caught.
    render(false, "connecting", false); // page open, nothing typed: the gate says nothing
    // The user types before the handshake finishes, and the grace period still applies.
    render(false, "syncing", true);
    act(() => { vi.advanceTimersByTime(GRACE_MS - 1); });
    expect(notify.persistent, "the grace period has become unreachable code").not.toHaveBeenCalled();
    // It still fires if the handshake never completes.
    act(() => { vi.advanceTimersByTime(1); });
    expect(notify.persistent).toHaveBeenCalledWith("notlive:c", "collab.notSaving.title", "collab.notSaving.syncing");
  });

  it("shows nothing on an ordinary page open", () => {
    // The grace period alone only narrows this window. The unsent-edit gate closes it.
    render(false, "connecting", false);
    render(false, "syncing", false);
    act(() => { vi.advanceTimersByTime(GRACE_MS * 2); });
    expect(notify.persistent).not.toHaveBeenCalled();
  });

  it("announces read-only at once", () => {
    // Read-only is not a waiting state, so there is no grace period.
    render(false, "read-only", false);
    expect(notify.persistent).toHaveBeenCalledWith("notlive:c", "collab.notSaving.readOnlyTitle", "collab.notSaving.readOnly");
  });
});
