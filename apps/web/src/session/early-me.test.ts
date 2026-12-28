// @vitest-environment happy-dom
//
// SessionProvider adopts the `/auth/me` request main.tsx starts before the first render, instead
// of sending a second one. A retry asks the server again.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

const apiCalls: string[] = [];
const respond = vi.fn<(path: string) => Promise<unknown>>();

vi.mock("../data/apiClient", () => ({
  apiFetch: async (path: string) => { apiCalls.push(path); return respond(path); },
  assetUrl: (p: string) => p,
  SEAT_PAUSED_EVENT: "wks:seat-paused",
}));

const { SessionProvider, useSession } = await import("./SessionProvider");
const { startEarlyMe, takeEarlyMe } = await import("./early-me");

let root: Root;
let statuses: string[];
let retry: (() => void) | null;
function Probe(): null {
  const s = useSession();
  statuses.push(s.status);
  retry = s.retryAuth;
  return null;
}
async function mount() {
  const el = document.createElement("div");
  document.body.appendChild(el);
  root = createRoot(el);
  await act(async () => { root.render(createElement(SessionProvider, null, createElement(Probe))); });
}
const meCalls = () => apiCalls.filter((p) => p === "/auth/me").length;
function statusError(status: number): Error {
  return Object.assign(new Error("x"), { status });
}

beforeEach(() => {
  apiCalls.length = 0;
  statuses = [];
  retry = null;
  respond.mockReset();
  takeEarlyMe(); // no leftover from a previous case
});
afterEach(async () => { await act(async () => root.unmount()); });

describe("the early session probe is adopted, not repeated", () => {
  it("signs in from the early probe with a single /auth/me request", async () => {
    let earlyRan = 0;
    respond.mockImplementation(async (p) => (p === "/auth/collab-token" ? { token: "ct" } : null));
    startEarlyMe(async () => { earlyRan++; return { sub: "s1", tenantId: "t1", displayName: "A", picture: null }; });
    await mount();
    expect(earlyRan).toBe(1);
    expect(meCalls(), "SessionProvider must not send a second probe").toBe(0);
    expect(statuses.at(-1)).toBe("authed");
  });

  it("a 401 from the early probe still reads as anon", async () => {
    startEarlyMe(() => Promise.reject(statusError(401)));
    await mount();
    expect(meCalls()).toBe(0);
    expect(statuses.at(-1)).toBe("anon");
  });

  it("fetches itself without an early probe, and a retry fetches again", async () => {
    respond.mockImplementation(async () => { throw statusError(500); });
    startEarlyMe(() => Promise.reject(statusError(500)));
    await mount();
    expect(statuses.at(-1)).toBe("unavailable");
    expect(meCalls()).toBe(0);
    await act(async () => { retry?.(); });
    expect(meCalls(), "the early probe is taken once; a retry is a fresh request").toBe(1);
  });
});
