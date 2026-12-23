// @vitest-environment happy-dom
// Guest token refresh: only 401 and 404 end the session. Transient failures retry.
import { describe, it, expect, vi, afterEach } from "vitest";
import { refreshGuestToken } from "./apiClient";

const respond = (status: number, body: unknown = {}) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }));
};

afterEach(() => { vi.unstubAllGlobals(); });

describe("guest token refresh outcomes", () => {
  it.each([500, 502, 503, 504, 408, 425])("keeps the session alive on %i", async (status) => {
    respond(status);
    expect(await refreshGuestToken("L", "t")).toEqual({ kind: "retry" });
  });

  it("retries on a network failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("network")));
    expect(await refreshGuestToken("L", "t")).toEqual({ kind: "retry" });
  });

  it("ends on 401 and 404", async () => {
    respond(404);
    expect(await refreshGuestToken("L", "t"), "the link itself is gone").toEqual({ kind: "ended", why: "gone" });
    respond(401, { error: "unauthorized" });
    expect(await refreshGuestToken("L", "t"), "the credential is dead").toEqual({ kind: "ended", why: "unauthorized" });
  });

  it("distinguishes the session ceiling from a dead credential", async () => {
    respond(401, { error: "session_ended" });
    expect(await refreshGuestToken("L", "t")).toEqual({ kind: "reenter" });
  });

  it("retries on a rate limit", async () => {
    respond(429);
    expect(await refreshGuestToken("L", "t")).toEqual({ kind: "retry" });
  });

  it("returns the renewed token", async () => {
    const tok = { token: "a.b.c", docName: "t:x:p:1", capability: "edit", readOnly: false };
    respond(200, tok);
    expect(await refreshGuestToken("L", "t")).toEqual({ kind: "renewed", minted: tok });
  });
});
