// @vitest-environment happy-dom
//
// The member's short-lived collab token is renewed at connection time, outside React state.
import { describe, it, expect, vi } from "vitest";
import { makeCollabTokenSource } from "./collab-token";

const expiringIn = (seconds: number): string => {
  const claims = btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + seconds }))
    .replace(/\+/g, "-").replace(/\//g, "_");
  return `header.${claims}.signature`;
};

describe("the member's collab credential", () => {
  it("mints a new token when the held one is about to expire", async () => {
    const fresh = expiringIn(600);
    const mint = vi.fn().mockResolvedValue(fresh);
    const s = makeCollabTokenSource(mint);
    s.set(expiringIn(10));
    expect(await s.get()).toBe(fresh);
    expect(mint).toHaveBeenCalledTimes(1);
  });

  it("does not mint while the held token is fresh", async () => {
    // Renewal is lazy, at connection time, so an idle tab costs the server nothing.
    const mint = vi.fn().mockResolvedValue(expiringIn(600));
    const s = makeCollabTokenSource(mint);
    s.set(expiringIn(600));
    expect(await s.get()).toBe(await s.get());
    expect(mint).not.toHaveBeenCalled();
  });

  it("mints once when two connections open together", async () => {
    // e.g. the page and a macro's ephemeral room. A second mint would replace a token already handed
    // to a socket.
    let release: (t: string) => void = () => {};
    const mint = vi.fn().mockReturnValue(new Promise<string>((r) => { release = r; }));
    const s = makeCollabTokenSource(mint);
    s.set(expiringIn(10));
    const both = Promise.all([s.get(), s.get()]);
    release(expiringIn(600));
    const [a, b] = await both;
    expect(a).toBe(b);
    expect(mint).toHaveBeenCalledTimes(1);
  });

  it("keeps the held token when the mint fails, and never throws", async () => {
    // A throw reaches permissionDeniedHandler, which disconnects and stops reconnecting. Returning the
    // held token lets the server decide and the next reconnect try again.
    const dying = expiringIn(10);
    for (const mint of [vi.fn().mockRejectedValue(new Error("down")), vi.fn().mockResolvedValue(null)]) {
      const s = makeCollabTokenSource(mint);
      s.set(dying);
      await expect(s.get()).resolves.toBe(dying);
    }
  });

  it("does not renew a dev-token session", async () => {
    const dev = "dev-token-value";
    const mint = vi.fn();
    const s = makeCollabTokenSource(mint, dev);
    expect(await s.get()).toBe(dev);
    expect(mint, "no mint for a dev token").not.toHaveBeenCalled();
  });

  it("forgets the credential on sign-out", async () => {
    const next = expiringIn(600);
    const mint = vi.fn().mockResolvedValue(next);
    const s = makeCollabTokenSource(mint);
    s.set(expiringIn(600));
    s.clear();
    // A socket opened after sign-out must not present the previous user's token.
    expect(await s.get()).toBe(next);
    expect(mint).toHaveBeenCalledTimes(1);
  });

  it("returns a stable getter, so the socket and Y.Doc are not rebuilt", () => {
    const s = makeCollabTokenSource(vi.fn());
    expect(s.get).toBe(s.get);
  });
});
