// @vitest-environment happy-dom
// Share link exchange during transient failures: 5xx and network errors are "unavailable" and must never read as a dead
// link, while 404 stays terminal.
import { describe, it, expect, vi, afterEach } from "vitest";
import { fetchGuestToken, refreshGuestToken } from "./apiClient";

const respond = (status: number, body: unknown = {}) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }));
};

afterEach(() => { vi.unstubAllGlobals(); });

describe("transient failures are not a revoked link", () => {
  it.each([500, 502, 503, 504, 408, 425])("says 'not now' on %i, not 'this link is dead'", async (status) => {
    respond(status);
    expect(await fetchGuestToken("L")).toBe("unavailable");
  });

  it("says 'not now' when a 200's body stops mid-stream", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true, status: 200,
      json: async () => { throw new TypeError("network error"); },
    }));
    await expect(fetchGuestToken("L")).resolves.toBe("unavailable");
  });

  it("retries on the renewal route when a 200's body stops mid-stream", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true, status: 200,
      json: async () => { throw new TypeError("network error"); },
    }));
    await expect(refreshGuestToken("L", "t")).resolves.toEqual({ kind: "retry" });
  });

  it("says 'not now' when the request fails to send", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    await expect(fetchGuestToken("L")).resolves.toBe("unavailable");
  });

  it("still calls a revoked link revoked", async () => {
    respond(404);
    expect(await fetchGuestToken("L"), "404 is the link answering for itself").toBeNull();
  });

  it("leaves the two answers that were already right alone", async () => {
    respond(401);
    expect(await fetchGuestToken("L")).toBe("password_required");
    respond(429);
    expect(await fetchGuestToken("L")).toBe("rate_limited");
  });

  it("mints when the server mints", async () => {
    const tok = { token: "a.b.c", docName: "t:x:p:1", capability: "edit", readOnly: false };
    respond(200, tok);
    expect(await fetchGuestToken("L")).toEqual(tok);
  });
});
