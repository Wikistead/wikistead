// @vitest-environment happy-dom
// Signing out clears the screen only when the server ended the session. A failed request leaves the
// cookie alive, so the member stays signed in and is told so.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

const api = vi.fn<(path: string) => Promise<unknown>>();
vi.mock("../data/apiClient", () => ({
  apiFetch: async (path: string) => api(path),
  assetUrl: (p: string) => p,
  SEAT_PAUSED_EVENT: "wks:seat-paused",
}));
const error = vi.fn<(title: string, opts?: { action?: { onClick: () => void } }) => void>();
vi.mock("../ui/toast", () => ({ notify: { error: (t: string, o?: never) => error(t, o) }, Toasts: () => null }));

const { SessionProvider, useSession } = await import("./SessionProvider");

let root: Root;
let session: ReturnType<typeof useSession>;
let logoutAnswer: () => Promise<unknown>;

function Probe(): null { session = useSession(); return null; }

beforeEach(async () => {
  error.mockReset();
  api.mockReset();
  api.mockImplementation(async (path) => {
    if (path === "/auth/me") return { sub: "u1" };
    if (path === "/auth/collab-token") return { token: "t" };
    return logoutAnswer();
  });
  root = createRoot(document.createElement("div"));
  await act(async () => { root.render(createElement(SessionProvider, null, createElement(Probe))); });
  expect(session.status).toBe("authed");
});
afterEach(async () => { await act(async () => root.unmount()); });

const fail = (status?: number) => () => Promise.reject(Object.assign(new Error("x"), { status }));

describe("logout", () => {
  it.each([[500], [undefined]])("stays signed in and offers a retry when the request fails (%s)", async (status) => {
    logoutAnswer = fail(status);
    await act(async () => { await session.logout(); });
    expect(session.status).toBe("authed");
    expect(session.sub).toBe("u1");
    expect(error).toHaveBeenCalledTimes(1);

    logoutAnswer = async () => null;
    await act(async () => { error.mock.calls[0]![1]!.action!.onClick(); });
    expect(session.status).toBe("anon");
  });

  it("treats 401 as already signed out", async () => {
    logoutAnswer = fail(401);
    await act(async () => { await session.logout(); });
    expect(session.status).toBe("anon");
    expect(error).not.toHaveBeenCalled();
  });
});
