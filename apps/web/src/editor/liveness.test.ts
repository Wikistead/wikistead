// Whether this client's edits are reaching the server, and why not when they are not.
import { describe, it, expect } from "vitest";
import { isLive, notLiveReason, type LivenessInputs } from "./liveness";

const LIVE: LivenessInputs = { connected: true, authenticated: true, authorizedScope: "read-write", synced: true, atCapacity: false };

describe("live means the edits are arriving", () => {
  it("requires all four conditions", () => {
    expect(isLive(LIVE)).toBe(true);
    // Each condition alone must make it false.
    expect(isLive({ ...LIVE, connected: false })).toBe(false);
    expect(isLive({ ...LIVE, authenticated: false })).toBe(false);
    expect(isLive({ ...LIVE, synced: false })).toBe(false);
    expect(isLive({ ...LIVE, authorizedScope: "readonly" })).toBe(false);
  });

  it("treats a read-only connection as not live", () => {
    // Connected, authenticated and synced, but the server discards every update. The provider emits
    // nothing for a rejected write, so the scope must be read directly.
    const readOnly: LivenessInputs = { ...LIVE, authorizedScope: "readonly" };
    expect(isLive(readOnly)).toBe(false);
    expect(notLiveReason(readOnly)).toBe("read-only");
  });

  it("treats an unset scope as not live", () => {
    // `authorizedScope` stays undefined until the server's authenticated message arrives.
    expect(isLive({ ...LIVE, authorizedScope: undefined })).toBe(false);
  });

  it("distinguishes waiting states from a lost edit right", () => {
    // Three of these resolve on their own. A lost edit right does not.
    expect(notLiveReason(LIVE)).toBe(null);
    expect(notLiveReason({ ...LIVE, connected: false })).toBe("connecting");
    expect(notLiveReason({ ...LIVE, authenticated: false })).toBe("unauthenticated");
    expect(notLiveReason({ ...LIVE, authorizedScope: "readonly" })).toBe("read-only");
    expect(notLiveReason({ ...LIVE, synced: false })).toBe("syncing");
  });

  it("reports reasons in the order a connection fails", () => {
    // A dropped socket reports `connecting` even though the last connection's scope is still set.
    expect(notLiveReason({ connected: false, authenticated: false, authorizedScope: "readonly", synced: false, atCapacity: false }))
      .toBe("connecting");
  });

  // A capacity refusal keeps the socket open (preserveConnection: true), so `connected` can be true
  // while `atCapacity` is set.
  it("reports at-capacity while the socket still reads connected", () => {
    expect(notLiveReason({ ...LIVE, authenticated: false, authorizedScope: undefined, synced: false, atCapacity: true }))
      .toBe("at-capacity");
    // It also takes precedence over every other reason:
    expect(notLiveReason({ connected: false, authenticated: false, authorizedScope: undefined, synced: false, atCapacity: true }))
      .toBe("at-capacity");
  });

  it("keeps a live connection live when atCapacity is false", () => {
    expect(notLiveReason(LIVE)).toBe(null); // LIVE already carries atCapacity: false
  });
});
