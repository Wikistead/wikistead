// @vitest-environment happy-dom
// The session carries the tenant's canonical origin from /auth/me, so a link built anywhere in
// the app can name the host the tenant announces. Absent (no custom domain) reads as null, never undefined.
import { describe, it, expect, vi } from "vitest";
import { createElement, useEffect, act } from "react";
import { createRoot } from "react-dom/client";

let meCanonical: string | null | undefined = "https://wiki.acme.example";

vi.mock("../data/apiClient", () => ({
  assetUrl: (p: string) => p,
  SEAT_PAUSED_EVENT: "wks:seat-paused",
  apiFetch: vi.fn(async (path: string) => {
    if (path === "/auth/me") return { sub: "s1", tenantId: "t1", isAdmin: false, displayName: "a", picture: null, ...(meCanonical === undefined ? {} : { canonicalOrigin: meCanonical }) };
    if (path === "/auth/collab-token") return { token: "header.e30.sig", expiresInSeconds: 300 };
    return null;
  }),
}));

const { SessionProvider, useSession } = await import("./SessionProvider");

async function settle(): Promise<string | null | undefined> {
  let seen: string | null | undefined;
  const Probe = () => {
    const s = useSession();
    useEffect(() => { if (s.status === "authed") seen = s.canonicalOrigin; }, [s.status, s.canonicalOrigin]);
    return null;
  };
  const root = createRoot(document.createElement("div"));
  await act(async () => { root.render(createElement(SessionProvider, null, createElement(Probe))); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  await act(async () => { root.unmount(); });
  return seen;
}

describe("the session's canonical origin", () => {
  it("adopts the origin /auth/me announced", async () => {
    meCanonical = "https://wiki.acme.example";
    expect(await settle()).toBe("https://wiki.acme.example");
  });

  it("is null when /auth/me announces none, or omits the field", async () => {
    meCanonical = null;
    expect(await settle()).toBeNull();
    meCanonical = undefined;
    expect(await settle()).toBeNull();
  });
});
