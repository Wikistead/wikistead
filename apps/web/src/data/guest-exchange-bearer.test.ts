// @vitest-environment happy-dom
// The share link exchange sends the held guest token as a bearer only when there is one, so the server
// can keep the visitor's pseudonym.
import { describe, it, expect, vi, afterEach } from "vitest";
import { fetchGuestToken } from "./apiClient";

const capture = () => {
  const f = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ token: "x" }) });
  vi.stubGlobal("fetch", f);
  return f;
};
const authOf = (f: ReturnType<typeof capture>) =>
  new Headers((f.mock.calls[0]![1] as RequestInit).headers as HeadersInit).get("authorization");

afterEach(() => { vi.unstubAllGlobals(); });

describe("share link exchange bearer", () => {
  it("sends the held token", async () => {
    const f = capture();
    await fetchGuestToken("L", undefined, "still.alive.token");
    expect(authOf(f)).toBe("Bearer still.alive.token");
  });

  it("sends no bearer on a first exchange", async () => {
    const f = capture();
    await fetchGuestToken("L");
    expect(authOf(f), "a visitor arriving for the first time holds no credential").toBeNull();
  });

  it("sends no bearer for a password link without a held token", async () => {
    const f = capture();
    await fetchGuestToken("L", "hunter2");
    expect(authOf(f)).toBeNull();
    const init = f.mock.calls[0]![1] as RequestInit;
    expect(new Headers(init.headers as HeadersInit).get("content-type")).toBe("application/json");
    expect(init.body).toBe(JSON.stringify({ password: "hunter2" }));
  });

  it("sends both password and token when re-entering a password link", async () => {
    const f = capture();
    await fetchGuestToken("L", "hunter2", "still.alive.token");
    const init = f.mock.calls[0]![1] as RequestInit;
    const h = new Headers(init.headers as HeadersInit);
    expect(h.get("authorization")).toBe("Bearer still.alive.token");
    expect(h.get("content-type"), "the password still has to arrive as JSON").toBe("application/json");
  });
});
