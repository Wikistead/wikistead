// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { useBeforeUnloadGuard } from "./unsyncedSignal";

function mount(unsynced: boolean) {
  const root = createRoot(document.createElement("div"));
  const Probe = () => { useBeforeUnloadGuard(unsynced); return null; };
  act(() => { root.render(createElement(Probe)); });
  return { unmount: () => act(() => { root.unmount(); }) };
}

function dispatchBeforeUnload(): BeforeUnloadEvent {
  const ev = new Event("beforeunload", { cancelable: true }) as BeforeUnloadEvent;
  window.dispatchEvent(ev);
  return ev;
}

describe("useBeforeUnloadGuard", () => {
  it("does not prevent unload when there is nothing unsynced", () => {
    const { unmount } = mount(false);
    const ev = dispatchBeforeUnload();
    expect(ev.defaultPrevented, "no listener should be armed with nothing at risk").toBe(false);
    unmount();
  });

  it("prevents unload while an edit hasn't reached the server", () => {
    const { unmount } = mount(true);
    const ev = dispatchBeforeUnload();
    expect(ev.defaultPrevented, "unsynced=true must call preventDefault()").toBe(true);
    expect(ev.returnValue, "Chromium requires a truthy returnValue to show its own prompt").toBeTruthy();
    unmount();
  });

  it("arms and disarms as `unsynced` flips", () => {
    let unsynced = true;
    const root = createRoot(document.createElement("div"));
    const Probe = () => { useBeforeUnloadGuard(unsynced); return null; };
    act(() => { root.render(createElement(Probe)); });
    expect(dispatchBeforeUnload().defaultPrevented).toBe(true);

    unsynced = false;
    act(() => { root.render(createElement(Probe)); });
    expect(dispatchBeforeUnload().defaultPrevented, "cleared once the edit reaches the server").toBe(false);

    act(() => { root.unmount(); });
  });

  it("removes its listener on unmount", () => {
    const { unmount } = mount(true);
    expect(dispatchBeforeUnload().defaultPrevented).toBe(true);
    unmount();
    expect(dispatchBeforeUnload().defaultPrevented, "nothing intercepts unload after unmount").toBe(false);
  });
});
