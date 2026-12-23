// @vitest-environment happy-dom
//
// The not-live toast only claims unsaved changes when there is an unsent local edit. It does not fire merely
// because the connection is not live yet (collab.notSaving.title).
import { describe, it, expect } from "vitest";
import { createUnsyncedLatch } from "./unsyncedSignal";
import { toastReason } from "./useNotLiveToast";

/** Drive a latch and record every value it actually notifies. */
function latchWithLog() {
  const seen: boolean[] = [];
  const latch = createUnsyncedLatch((v) => seen.push(v));
  return { latch, seen };
}

describe("the unsynced latch", () => {
  it("is not unsynced with zero edits, even while the connection is not live", () => {
    // `startSync()` resets the provider's counter to 1 on every socket open (0 would be the obvious guess).
    const { latch, seen } = latchWithLog();
    latch.noteLive(false); // mount: not connected yet
    latch.noteAck(1); // the provider's reset-to-1 on socket open, with nothing typed
    expect(latch.value, "nothing typed, nothing at risk").toBe(false);
    expect(seen, "and nobody is notified, so the toast never renders").toEqual([]);
  });

  it("is unsynced after a local edit while not live", () => {
    const { latch, seen } = latchWithLog();
    latch.noteLive(false);
    latch.noteLocalUpdate();
    expect(latch.value).toBe(true);
    expect(seen).toEqual([true]);
  });

  it("never notifies the host while typing live", () => {
    // Editor state on the host's React render path breaks awareness. While live the count toggles
    // 0↔1 per keystroke, so the value is ANDed with liveness.
    const { latch, seen } = latchWithLog();
    latch.noteLive(true);
    for (let i = 0; i < 200; i++) {
      latch.noteLocalUpdate(); // the keystroke
      latch.noteAck(1); // the provider's increment
      latch.noteAck(0); // the server's ack
    }
    expect(latch.value).toBe(false);
    expect(seen.length, "200 keystrokes produced host re-renders").toBe(0);
  });

  it("clears a latch set while offline on the provider's ack", () => {
    const { latch, seen } = latchWithLog();
    latch.noteLive(false);
    latch.noteLocalUpdate();
    latch.noteAck(1); // reconnect: startSync resets to 1, still pending
    expect(latch.value, "the handshake is not the ack").toBe(true);
    latch.noteAck(0); // the server took it
    expect(latch.value).toBe(false);
    expect(seen).toEqual([true, false]);
  });

  it("clears when the count overshoots below zero", () => {
    // `decrementUnsyncedChanges()` has no floor, and a reconnect can drive it negative, so the
    // latch clears on `<= 0`.
    const { latch } = latchWithLog();
    latch.noteLive(false);
    latch.noteLocalUpdate();
    latch.noteAck(-3);
    expect(latch.value, "an overshot count still means the server has everything").toBe(false);
  });

  it("going live clears the value but remembers the unacknowledged edit", () => {
    // Liveness is not an ack: if the connection drops again before an ack, the edit is at risk again.
    const { latch } = latchWithLog();
    latch.noteLive(false);
    latch.noteLocalUpdate();
    latch.noteLive(true);
    expect(latch.value).toBe(false);
    latch.noteLive(false);
    expect(latch.value, "an edit the server never acknowledged is still at risk").toBe(true);
  });

  it("starts with nothing pending", () => {
    // View-only members never call `connect()`, so the default is what they see.
    const { latch, seen } = latchWithLog();
    expect(latch.value).toBe(false);
    expect(seen).toEqual([]);
  });
});

describe("toastReason", () => {
  it("is silent when not live and nothing is typed", () => {
    expect(toastReason({ canEdit: true, reason: "connecting", unsynced: false })).toBeNull();
    expect(toastReason({ canEdit: true, reason: "syncing", unsynced: false })).toBeNull();
    expect(toastReason({ canEdit: true, reason: "unauthenticated", unsynced: false })).toBeNull();
  });

  it("returns the reason when not live with an unsent edit", () => {
    expect(toastReason({ canEdit: true, reason: "connecting", unsynced: true })).toBe("connecting");
    expect(toastReason({ canEdit: true, reason: "syncing", unsynced: true })).toBe("syncing");
  });

  it("reports read-only even with nothing typed", () => {
    // Losing edit rights is reported immediately, without waiting for the next keystroke.
    expect(toastReason({ canEdit: true, reason: "read-only", unsynced: false })).toBe("read-only");
  });

  it("is silent on a live connection whatever the latch holds", () => {
    expect(toastReason({ canEdit: true, reason: null, unsynced: true })).toBeNull();
  });

  it("is silent on a view-only surface, including when read-only", () => {
    // View-only never joins the collab room, so its liveness stays at "connecting". A user who never
    // had edit rights has not lost any.
    expect(toastReason({ canEdit: false, reason: "connecting", unsynced: true })).toBeNull();
    expect(toastReason({ canEdit: false, reason: "read-only", unsynced: false })).toBeNull();
  });
});
