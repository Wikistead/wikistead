// @vitest-environment happy-dom
//
// SessionProvider's `/auth/me` probe maps a 401 to "anon" but a 500 or network failure to
// "unavailable", so a server fault never sends a signed-in member to the sign-in screen.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

type ApiFetchCall = { path: string; count: number };
const authMe = vi.fn<(path: string, bearer: unknown, init?: unknown) => Promise<unknown>>();
const calls: ApiFetchCall[] = [];

vi.mock("../data/apiClient", () => ({
  apiFetch: async (path: string, bearer: unknown, init?: unknown) => {
    const entry = calls.find((c) => c.path === path);
    if (entry) entry.count++; else calls.push({ path, count: 1 });
    return authMe(path, bearer, init);
  },
  assetUrl: (p: string) => p,
  SEAT_PAUSED_EVENT: "wks:seat-paused",
}));

const { SessionProvider, useSession } = await import("./SessionProvider");

function statusError(status: number, message = "x"): Error {
  const e = new Error(message);
  (e as unknown as { status: number }).status = status;
  return e;
}

let root: Root;
let container: HTMLDivElement;
let statuses: string[];
let retryAuth: (() => void) | null;

function Probe(): null {
  const s = useSession();
  statuses.push(s.status);
  retryAuth = s.retryAuth;
  return null;
}

async function mount(children: ReactNode = createElement(Probe)) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(createElement(SessionProvider, null, children));
  });
}

beforeEach(() => {
  statuses = [];
  retryAuth = null;
  calls.length = 0;
  authMe.mockReset();
  // VITE_DEV_TOKEN is unset here, so the provider takes the cookie path.
});
afterEach(async () => { await act(async () => root.unmount()); });

describe("session probe failures", () => {
  it("treats a 401 as anon", async () => {
    authMe.mockImplementation(async () => { throw statusError(401); });
    await mount();
    expect(statuses.at(-1)).toBe("anon");
  });

  it("treats a 500 as unavailable, not anon", async () => {
    authMe.mockImplementation(async () => { throw statusError(500); });
    await mount();
    expect(statuses.at(-1), "a signed-in member must not be dropped to the sign-in screen").toBe("unavailable");
    expect(statuses, "never passes through anon").not.toContain("anon");
  });

  it("treats a network failure as unavailable", async () => {
    authMe.mockImplementation(async () => { throw new TypeError("Failed to fetch"); });
    await mount();
    expect(statuses.at(-1)).toBe("unavailable");
  });

  it("re-runs the probe on retryAuth, going loading then authed", async () => {
    let attempt = 0;
    authMe.mockImplementation(async (path: string) => {
      if (path === "/auth/me") {
        attempt++;
        if (attempt === 1) throw statusError(500);
        return { sub: "u1", tenantId: "t1", canonicalOrigin: null, isAdmin: false, displayName: "Ada", picture: null };
      }
      if (path === "/auth/collab-token") return { token: "tok-1" };
      throw new Error(`unexpected apiFetch path in test: ${path}`);
    });
    await mount();
    expect(statuses.at(-1)).toBe("unavailable");
    statuses.length = 0;
    expect(retryAuth, "the unavailable screen's retry button needs this").not.toBeNull();
    await act(async () => { retryAuth!(); });
    // "loading" is set synchronously.
    expect(statuses[0]).toBe("loading");
    expect(statuses.at(-1)).toBe("authed");
    const meCalls = calls.find((c) => c.path === "/auth/me");
    expect(meCalls?.count, "retryAuth re-runs the probe").toBe(2);
  });
});
