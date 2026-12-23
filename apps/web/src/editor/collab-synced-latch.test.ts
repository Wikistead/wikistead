import { describe, it, expect, vi } from "vitest";
import { makeSyncedLatch } from "./collab";

// makeSyncedLatch: fires earlier callbacks on sync, later ones immediately, and never twice.

describe("makeSyncedLatch", () => {
  it("starts un-synced", () => {
    expect(makeSyncedLatch().synced).toBe(false);
  });

  it("fires an earlier waiter once when sync completes", () => {
    const latch = makeSyncedLatch();
    const cb = vi.fn();
    latch.onSynced(cb);
    expect(cb).not.toHaveBeenCalled();
    latch.markSynced();
    expect(cb).toHaveBeenCalledTimes(1);
    expect(latch.synced).toBe(true);
  });

  it("fires a later waiter immediately", () => {
    const latch = makeSyncedLatch();
    latch.markSynced();
    const cb = vi.fn();
    latch.onSynced(cb);
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it("does not re-fire waiters on a second markSynced", () => {
    const latch = makeSyncedLatch();
    const cb = vi.fn();
    latch.onSynced(cb);
    latch.markSynced();
    latch.markSynced(); // e.g. a reconnect
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it("fires all earlier waiters once, in order", () => {
    const latch = makeSyncedLatch();
    const order: number[] = [];
    latch.onSynced(() => order.push(1));
    latch.onSynced(() => order.push(2));
    latch.markSynced();
    expect(order).toEqual([1, 2]);
  });
});
