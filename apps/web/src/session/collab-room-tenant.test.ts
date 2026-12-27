// @vitest-environment happy-dom
//
// The collaboration room is named after the tenant the server resolved. A build-time constant would mix tenants.
// Otherwise the room name would not match the collab token's tenant and the server would refuse it.
import { describe, it, expect, vi } from "vitest";
import { createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";

const ME_TENANT = "19bb5589-f194-4927-b702-aa99e46a6f34";

vi.mock("../data/apiClient", () => ({
  assetUrl: (p: string) => p,
  SEAT_PAUSED_EVENT: "wks:seat-paused",
  apiFetch: vi.fn(async (path: string) => {
    if (path === "/auth/me") return { sub: "wlocal_abc", tenantId: ME_TENANT, isAdmin: false, displayName: "admin", picture: null };
    if (path === "/auth/collab-token") return { token: "header.e30.sig", expiresInSeconds: 300 };
    return null;
  }),
}));

const { SessionProvider, useSession } = await import("./SessionProvider");

describe("the collab room's tenant comes from the session, not the build", () => {
  it("adopts the tenant /auth/me resolved from the Host", async () => {
    const seen: string[] = [];
    const Probe = () => {
      const s = useSession();
      useEffect(() => { seen.push(`${s.status}:${s.tenantId}`); }, [s.status, s.tenantId]);
      return null;
    };
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => { root.render(createElement(SessionProvider, null, createElement(Probe))); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(seen.at(-1), `session settled as ${seen.join(" → ")}`).toBe(`authed:${ME_TENANT}`);
    // With the build-time constant restored, the last entry would read `authed:tenant_dev`.
    expect(seen.at(-1)).not.toContain("tenant_dev");
    await act(async () => { root.unmount(); });
  });
});
