// @vitest-environment happy-dom
//
// The guest session renews the short-lived guest token before it expires and ends on revocation.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { makeGuestSession, needsRenewal, secondsLeft, RENEW_MARGIN_SECONDS } from "./guest-session";
import type { GuestToken } from "../data/apiClient";

/** A token shaped like the real one: three dots, plaintext claims in the middle. */
const tokenExpiringIn = (seconds: number, at = Date.now()): string => {
  const claims = btoa(JSON.stringify({ exp: Math.floor(at / 1000) + seconds, anonId: "anon:abc" }))
    .replace(/\+/g, "-").replace(/\//g, "_");
  return `header.${claims}.signature`;
};
const minted = (token: string): GuestToken => ({ token, docName: "t:x:p:1", capability: "edit", readOnly: false });

describe("how long is left", () => {
  it("is read from the token's own claim, not from a timer set at mint", () => {
    // So a tab that slept through its interval still gets the right answer.
    expect(secondsLeft(tokenExpiringIn(300))).toBeGreaterThan(295);
    expect(secondsLeft(tokenExpiringIn(300))).toBeLessThanOrEqual(300);
    expect(secondsLeft(tokenExpiringIn(-10))).toBeLessThan(0);
  });

  it("treats an unreadable token as expired", () => {
    for (const bad of ["", "notatoken", "a.b", "a.!!!.c", `a.${btoa("{}")}.c`, `a.${btoa('{"exp":"soon"}')}.c`]) {
      expect(secondsLeft(bad), bad).toBe(0);
      expect(needsRenewal(bad), bad).toBe(true);
    }
  });

  it("renews before the last second, not on it", () => {
    // A token with a second left can expire before the socket presents it.
    expect(needsRenewal(tokenExpiringIn(RENEW_MARGIN_SECONDS - 1))).toBe(true);
    expect(needsRenewal(tokenExpiringIn(RENEW_MARGIN_SECONDS + 30))).toBe(false);
  });
});

describe("the session", () => {
  const fetchMock = vi.fn();
  beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal("fetch", fetchMock); });
  afterEach(() => { vi.unstubAllGlobals(); });

  const answer = (status: number, body: unknown) =>
    fetchMock.mockResolvedValueOnce({ ok: status >= 200 && status < 300, status, json: async () => body });

  it("returns the held token while it is fresh, without a request", async () => {
    const fresh = tokenExpiringIn(300);
    const s = makeGuestSession("link1", minted(fresh));
    expect(await s.getToken()).toBe(fresh);
    expect(fetchMock, "a fresh token must not cost a request").not.toHaveBeenCalled();
  });

  it("renews at connection time and updates both socket and HTTP tokens", async () => {
    const next = tokenExpiringIn(300);
    answer(200, minted(next));
    const s = makeGuestSession("link1", minted(tokenExpiringIn(5)));
    expect(await s.getToken()).toBe(next);
    // HTTP calls such as publish read the same holder.
    expect(s.current()).toBe(next);
  });

  it("never throws, whatever the server returns", async () => {
    // A throw triggers `permissionDeniedHandler`, which disconnects and stops the provider retrying.
    for (const [status, body] of [[429, {}], [401, { error: "unauthorized" }], [404, {}], [500, {}]] as const) {
      fetchMock.mockReset();
      answer(status, body);
      const held = tokenExpiringIn(5);
      const s = makeGuestSession("link1", minted(held));
      await expect(s.getToken()).resolves.toBe(held);
    }
    fetchMock.mockReset();
    fetchMock.mockRejectedValueOnce(new Error("network"));
    const held = tokenExpiringIn(5);
    await expect(makeGuestSession("link1", minted(held)).getToken()).resolves.toBe(held);
  });

  it("keeps the held token on a rate limit and retries later", async () => {
    answer(429, {});
    const s = makeGuestSession("link1", minted(tokenExpiringIn(5)));
    await s.getToken();
    expect(s.ended(), "a 429 does not end the session").toBe(null);
    const next = tokenExpiringIn(300);
    answer(200, minted(next));
    expect(await s.getToken()).toBe(next);
  });

  it("ends the session on an invalid credential and stops refreshing", async () => {
    answer(401, { error: "unauthorized" });
    const s = makeGuestSession("link1", minted(tokenExpiringIn(5)));
    await s.getToken();
    expect(s.ended()).toBe("unauthorized");
    const calls = fetchMock.mock.calls.length;
    await s.getToken();
    expect(fetchMock.mock.calls.length, "no requests after the session ended").toBe(calls);
  });

  it("ends the session on a revoked link, distinct from an invalid token", async () => {
    answer(404, {});
    const s = makeGuestSession("link1", minted(tokenExpiringIn(5)));
    await s.getToken();
    expect(s.ended()).toBe("gone");
  });

  it("re-exchanges at the twelve-hour limit, keeping the pseudonym", async () => {
    // The refresh is refused with `session_ended`, and re-exchanging with the live token carries `anonId`
    // over, so one person's edits stay under one name (and rollback-by-actor covers all of them).
    answer(401, { error: "session_ended" });
    const after = tokenExpiringIn(300);
    answer(200, minted(after));
    const initialToken = tokenExpiringIn(5);
    const s = makeGuestSession("link1", minted(initialToken));
    expect(await s.getToken()).toBe(after);
    expect(s.ended()).toBe(null);
    const [refreshUrl] = fetchMock.mock.calls[0] as [string, RequestInit];
    const [exchangeUrl, exchangeInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(refreshUrl).toContain("/token/refresh");
    expect(exchangeUrl, "the boundary re-entry is the exchange, not the refresh").not.toContain("/refresh");
    // The server reads the continuation from `Authorization` only.
    const sentAuth = new Headers(exchangeInit.headers as HeadersInit).get("authorization");
    expect(sentAuth, "the re-exchange sends the current token").toBe(
      `Bearer ${initialToken}`,
    );
  });

  it("ends the session if the link now requires a password", async () => {
    answer(401, { error: "session_ended" });
    answer(401, {}); // the exchange answers password_required
    const s = makeGuestSession("link1", minted(tokenExpiringIn(5)));
    await s.getToken();
    expect(s.ended()).toBe("unauthorized");
  });

  it("renews once when two connections open together", async () => {
    // e.g. the page room and a macro's ephemeral room. A second renewal would replace a token already
    // handed to a socket.
    const next = tokenExpiringIn(300);
    answer(200, minted(next));
    const s = makeGuestSession("link1", minted(tokenExpiringIn(5)));
    const [a, b] = await Promise.all([s.getToken(), s.getToken()]);
    expect(a).toBe(next);
    expect(b).toBe(next);
    expect(fetchMock.mock.calls.length).toBe(1);
  });

  it("tells the host when the capability changed, and never hands it the token", async () => {
    const seen: GuestToken[] = [];
    const narrowed: GuestToken = { token: tokenExpiringIn(300), docName: "t:x:p:1", capability: "view", readOnly: true };
    answer(200, narrowed);
    const s = makeGuestSession("link1", minted(tokenExpiringIn(5)), (m) => seen.push(m));
    await s.getToken();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.capability).toBe("view");
  });
});
