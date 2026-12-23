import { describe, it, expect, vi, afterEach } from "vitest";
import { scheduleAt, MAX_TIMER_DELAY_MS, makeGuestExpiryExtension } from "../guest-expiry.js";

afterEach(() => { vi.useRealTimers(); });

describe("scheduleAt", () => {
  it("fires at the deadline, not before", () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    scheduleAt(Date.now() + 5000, fn);
    vi.advanceTimersByTime(4999);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("does not fire early for a deadline beyond the platform's maximum timer delay", () => {
    // A bare setTimeout with this delay overflows and fires at once, closing the guest the moment
    // they joined a link that expires in a month.
    vi.useFakeTimers();
    const fn = vi.fn();
    const thirtyDays = 30 * 24 * 3600 * 1000;
    expect(thirtyDays).toBeGreaterThan(MAX_TIMER_DELAY_MS);
    scheduleAt(Date.now() + thirtyDays, fn);
    vi.advanceTimersByTime(MAX_TIMER_DELAY_MS);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(thirtyDays - MAX_TIMER_DELAY_MS - 1);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("fires on the next tick for a deadline already past", () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    scheduleAt(Date.now() - 1000, fn);
    vi.advanceTimersByTime(0);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("never fires once cancelled", () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const cancel = scheduleAt(Date.now() + 1000, fn);
    cancel();
    vi.advanceTimersByTime(5000);
    expect(fn).not.toHaveBeenCalled();
  });
});

describe("makeGuestExpiryExtension", () => {
  const fakeConnection = () => {
    const c = {
      closed: 0,
      close: () => { c.closed++; },
      document: { hasConnection: () => true },
    };
    return c;
  };
  const payload = (context: unknown, conn: ReturnType<typeof fakeConnection>, socketId = "s1") =>
    ({ context, socketId, documentName: "t:T:p:P", connectionInstance: conn }) as never;

  it("closes a guest connection at its link's deadline", async () => {
    vi.useFakeTimers();
    const ext = makeGuestExpiryExtension();
    const conn = fakeConnection();
    await ext.connected!(payload({ principal: { kind: "guest" }, expiresAt: Date.now() + 1000 }, conn));
    vi.advanceTimersByTime(999);
    expect(conn.closed).toBe(0);
    vi.advanceTimersByTime(1);
    expect(conn.closed).toBe(1);
  });

  it("cancels the close when the connection ends first", async () => {
    vi.useFakeTimers();
    const ext = makeGuestExpiryExtension();
    const conn = fakeConnection();
    await ext.connected!(payload({ principal: { kind: "guest" }, expiresAt: Date.now() + 1000 }, conn));
    await ext.onDisconnect!({ socketId: "s1", documentName: "t:T:p:P" } as never);
    vi.advanceTimersByTime(5000);
    expect(conn.closed).toBe(0);
  });

  it("leaves members and permanent-link guests alone", async () => {
    vi.useFakeTimers();
    const ext = makeGuestExpiryExtension();
    const member = fakeConnection();
    const permanent = fakeConnection();
    await ext.connected!(payload({ principal: { kind: "member" }, expiresAt: Date.now() + 10 }, member, "m"));
    await ext.connected!(payload({ principal: { kind: "guest" }, expiresAt: null }, permanent, "g"));
    vi.advanceTimersByTime(5000);
    expect(member.closed).toBe(0);
    expect(permanent.closed).toBe(0);
  });
});
