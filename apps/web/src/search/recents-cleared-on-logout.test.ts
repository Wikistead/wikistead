// @vitest-environment happy-dom
//
// Signing out clears the search palette's recent-page lists from this device, so the next person on
// a shared browser inherits no history. Uses the real SessionProvider's `logout`.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("../data/apiClient", () => ({
  apiFetch: async (path: string) => (path === "/auth/me" ? { sub: "alice", tenantId: "t1" } : null),
  assetUrl: (p: string) => p,
  SEAT_PAUSED_EVENT: "wks:seat-paused",
}));

const { SessionProvider, useSession } = await import("../session/SessionProvider");
const { recordRecentPage, readRecentPages, recentPagesKey } = await import("./commands");

let root: Root;
let logout: (() => Promise<void>) | null = null;

function Probe(): null {
  logout = useSession().logout;
  return null;
}

afterEach(async () => { await act(async () => root.unmount()); localStorage.clear(); });

describe("recents are cleared on sign-out", () => {
  it("logout removes every recents list and leaves other device settings alone", async () => {
    recordRecentPage(recentPagesKey("t1", "alice"), "p1");
    recordRecentPage(recentPagesKey("t1", "bob"), "p2");
    localStorage.setItem("wks.theme", "dark");
    const host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => { root.render(createElement(SessionProvider, null, createElement(Probe))); });
    expect(readRecentPages(recentPagesKey("t1", "alice"))).toEqual(["p1"]);
    await act(async () => { await logout!(); });
    expect(readRecentPages(recentPagesKey("t1", "alice"))).toEqual([]);
    expect(readRecentPages(recentPagesKey("t1", "bob"))).toEqual([]);
    expect(localStorage.getItem("wks.theme")).toBe("dark");
  });
});
