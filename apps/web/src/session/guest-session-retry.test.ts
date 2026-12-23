// @vitest-environment happy-dom
//
// The guest session reconnects after a failed token refresh, with backoff and a retry limit.
// The provider disconnects on permission denial and never reconnects on its own.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { makeGuestSession, RETRY_DELAYS_MS } from "./guest-session";
import type { GuestToken } from "../data/apiClient";

const tokenExpiringIn = (seconds: number): string => {
  const claims = btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + seconds, anonId: "anon:abc" }))
    .replace(/\+/g, "-").replace(/\//g, "_");
  return `header.${claims}.signature`;
};
const minted = (token: string): GuestToken => ({ token, docName: "t:x:p:1", capability: "edit", readOnly: false });

/** Collects what the session asked to wait for, and lets the case decide when time passes. */
function fakeClock() {
  const queued: { fn: () => void; ms: number }[] = [];
  // Every delay requested, kept apart from the queue so fired timers are still recorded.
  const asked: number[] = [];
  return {
    schedule: (fn: () => void, ms: number) => { queued.push({ fn, ms }); asked.push(ms); },
    delays: () => [...asked],
    fire: () => { const q = queued.shift(); q?.fn(); },
    pending: () => queued.length,
  };
}

let refresh: ReturnType<typeof vi.fn>;
let exchange: ReturnType<typeof vi.fn>;
vi.mock("../data/apiClient", () => ({
  refreshGuestToken: (...a: unknown[]) => refresh(...a),
  fetchGuestToken: (...a: unknown[]) => exchange(...a),
}));

beforeEach(() => {
  refresh = vi.fn();
  exchange = vi.fn();
});
afterEach(() => { vi.restoreAllMocks(); });

describe("guest session reconnect", () => {
  it("reconnects after a rate-limited refresh", () => {
    const clock = fakeClock();
    refresh.mockResolvedValue({ kind: "retry" });
    const s = makeGuestSession("L", minted(tokenExpiringIn(5)), undefined, clock.schedule);
    const reconnect = vi.fn();
    s.onReconnect(reconnect);

    return s.getToken().then(() => {
      expect(clock.pending(), "a retry is scheduled").toBe(1);
      expect(reconnect, "waits before reconnecting").not.toHaveBeenCalled();
      clock.fire();
      expect(reconnect).toHaveBeenCalledTimes(1);
    });
  });

  it("backs off on each retry and eventually stops", async () => {
    const clock = fakeClock();
    refresh.mockResolvedValue({ kind: "retry" });
    const s = makeGuestSession("L", minted(tokenExpiringIn(5)), undefined, clock.schedule);
    s.onReconnect(() => {});
    for (let i = 0; i < RETRY_DELAYS_MS.length + 2; i++) { await s.getToken(); clock.fire(); }
    expect(clock.delays()).toEqual(RETRY_DELAYS_MS);
    expect(s.retriesLeft(), "retries are exhausted").toBe(0);
    // Another failure schedules nothing.
    await s.getToken();
    expect(clock.delays()).toEqual(RETRY_DELAYS_MS);
  });

  it("resets the retry budget after a successful refresh", async () => {
    const clock = fakeClock();
    refresh.mockResolvedValueOnce({ kind: "retry" })
      .mockResolvedValueOnce({ kind: "renewed", minted: minted(tokenExpiringIn(600)) });
    const s = makeGuestSession("L", minted(tokenExpiringIn(5)), undefined, clock.schedule);
    s.onReconnect(() => {});
    await s.getToken();
    expect(s.retriesLeft()).toBe(RETRY_DELAYS_MS.length - 1);
    await s.getToken();
    expect(s.retriesLeft(), "retry budget is reset").toBe(RETRY_DELAYS_MS.length);
  });

  it("does not reconnect once the session has ended", async () => {
    const clock = fakeClock();
    refresh.mockResolvedValue({ kind: "ended", why: "unauthorized" });
    const s = makeGuestSession("L", minted(tokenExpiringIn(5)), undefined, clock.schedule);
    const reconnect = vi.fn();
    s.onReconnect(reconnect);
    await s.getToken();
    expect(clock.pending(), "no retry for an ended session").toBe(0);
    expect(s.ended()).toBe("unauthorized");
  });

  it("drops a pending reconnect when the session ends before it fires", async () => {
    // Order matters: retry is scheduled, then the session ends, then the delay elapses.
    const clock = fakeClock();
    refresh.mockResolvedValueOnce({ kind: "retry" })
      .mockResolvedValueOnce({ kind: "ended", why: "unauthorized" });
    const s = makeGuestSession("L", minted(tokenExpiringIn(5)), undefined, clock.schedule);
    const reconnect = vi.fn();
    s.onReconnect(reconnect);
    await s.getToken();                 // schedules
    await s.getToken();                 // the session ends
    expect(s.ended()).toBe("unauthorized");
    clock.fire();
    expect(reconnect, "no reconnect after the session ended").not.toHaveBeenCalled();
  });

  it("does not reconnect after the provider is torn down", async () => {
    const clock = fakeClock();
    refresh.mockResolvedValue({ kind: "retry" });
    const s = makeGuestSession("L", minted(tokenExpiringIn(5)), undefined, clock.schedule);
    const reconnect = vi.fn();
    s.onReconnect(reconnect);
    await s.getToken();
    s.onReconnect(null); // the editor tore the provider down while the delay was running
    clock.fire();
    expect(reconnect).not.toHaveBeenCalled();
  });

  it("retries a throttled re-exchange at the twelve-hour boundary too", async () => {
    const clock = fakeClock();
    refresh.mockResolvedValue({ kind: "reenter" });
    exchange.mockResolvedValue("rate_limited");
    const s = makeGuestSession("L", minted(tokenExpiringIn(5)), undefined, clock.schedule);
    s.onReconnect(() => {});
    await s.getToken();
    expect(clock.pending(), "a rate limit at the boundary is retried").toBe(1);
    expect(s.ended()).toBeNull();
  });

  // At the boundary, a `null` re-exchange ends the session, while rate_limited and unavailable retry.
  it("ends at the boundary only when the link is gone", async () => {
    const clock = fakeClock();
    refresh.mockResolvedValue({ kind: "reenter" });
    exchange.mockResolvedValue(null); // 404: the link was revoked
    const s = makeGuestSession("L", minted(tokenExpiringIn(5)), undefined, clock.schedule);
    s.onReconnect(() => {});
    await s.getToken();
    expect(s.ended(), "a revoked link does not get retried forever").toBe("gone");
    expect(clock.pending(), "no retry is pending").toBe(0);
  });

  it("does not end when the server is unavailable", async () => {
    const clock = fakeClock();
    refresh.mockResolvedValue({ kind: "reenter" });
    exchange.mockResolvedValue("unavailable"); // 5xx / a request that never arrived
    const s = makeGuestSession("L", minted(tokenExpiringIn(5)), undefined, clock.schedule);
    s.onReconnect(() => {});
    await s.getToken();
    expect(s.ended(), "a restart is not a revocation").toBeNull();
    expect(clock.pending()).toBe(1);
  });

  it("ends when the link now requires a password", async () => {
    const clock = fakeClock();
    refresh.mockResolvedValue({ kind: "reenter" });
    exchange.mockResolvedValue("password_required");
    const s = makeGuestSession("L", minted(tokenExpiringIn(5)), undefined, clock.schedule);
    s.onReconnect(() => {});
    await s.getToken();
    expect(s.ended()).toBe("unauthorized");
    expect(clock.pending()).toBe(0);
  });
});
