// @vitest-environment happy-dom
// The not-live toast waits GRACE_MS before the first live (the handshake is usually sub-second), and
// shows immediately after a disconnect once the editor has been live.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useNotLiveToast, GRACE_MS } from "./useNotLiveToast";
import { notify } from "../ui/toast";
import type { NotLiveReason } from "./liveness";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../ui/toast", () => ({ notify: { persistent: vi.fn(), dismiss: vi.fn() } }));

// `live` is passed explicitly: `reason` can be null on a connection that was never live (nothing
// unsent), so it cannot be used to infer liveness.
function Harness({ id, reason, live }: { id: string; reason: NotLiveReason | null; live: boolean }) {
  useNotLiveToast(id, reason, live);
  return null;
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host); });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

const render = (id: string, reason: NotLiveReason | null, live = false) =>
  act(() => { root.render(createElement(Harness, { id, reason, live })); });

describe("pre-live toast is delayed by a grace period, post-live is not", () => {
  it("does not toast when the handshake completes within the grace period", () => {
    render("notlive:p1", "connecting");
    act(() => { vi.advanceTimersByTime(GRACE_MS - 1); });
    expect(notify.persistent).not.toHaveBeenCalled();
    render("notlive:p1", null, true); // synced before the grace period elapsed
    act(() => { vi.advanceTimersByTime(GRACE_MS); });
    expect(notify.persistent).not.toHaveBeenCalled();
  });

  it("toasts once the grace period elapses before the first live", () => {
    render("notlive:p2", "connecting");
    act(() => { vi.advanceTimersByTime(GRACE_MS - 1); });
    expect(notify.persistent).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(1); });
    expect(notify.persistent).toHaveBeenCalledWith("notlive:p2", "collab.notSaving.title", "collab.notSaving.connecting");
  });

  it("does not restart the grace timer when the reason changes before live", () => {
    render("notlive:p3", "connecting");
    act(() => { vi.advanceTimersByTime(GRACE_MS - 100); });
    render("notlive:p3", "syncing"); // reason changes, but never went live
    act(() => { vi.advanceTimersByTime(100); }); // total elapsed = GRACE_MS from the first non-null reason
    expect(notify.persistent).toHaveBeenCalledWith("notlive:p3", "collab.notSaving.title", "collab.notSaving.syncing");
  });

  it("shows a disconnect after having been live immediately", () => {
    render("notlive:p4", null, true); // reaches live first
    render("notlive:p4", "syncing"); // then drops
    // No timer advance.
    expect(notify.persistent).toHaveBeenCalledWith("notlive:p4", "collab.notSaving.title", "collab.notSaving.syncing");
  });

  it("cancels a pending grace timer on going live", () => {
    render("notlive:p5", "connecting");
    render("notlive:p5", null, true);
    act(() => { vi.advanceTimersByTime(GRACE_MS * 2); });
    expect(notify.persistent).not.toHaveBeenCalled();
    expect(notify.dismiss).toHaveBeenCalledWith("notlive:p5");
  });

  it("clears a pending grace timer on unmount", () => {
    render("notlive:p6", "connecting");
    act(() => { root.unmount(); });
    act(() => { vi.advanceTimersByTime(GRACE_MS * 2); });
    expect(notify.persistent).not.toHaveBeenCalled();
  });
});
