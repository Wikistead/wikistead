// connect().onSynced: whether the Y.Text has received the server's content, which gates the editable
// surface in Editor.tsx. Uses a mocked provider.
import { describe, it, expect, vi, beforeEach } from "vitest";

const captured: { opts: Record<string, unknown> | null } = { opts: null };
const providerInstance = { awareness: null, authorizedScope: undefined as string | undefined, isSynced: false, on: vi.fn(), off: vi.fn(), destroy: vi.fn() };

vi.mock("@hocuspocus/provider", () => ({
  WebSocketStatus: { Connecting: "connecting", Connected: "connected", Disconnected: "disconnected" },
  HocuspocusProviderWebsocket: class { destroy = vi.fn(); },
  HocuspocusProvider: class {
    constructor(opts: Record<string, unknown>) {
      captured.opts = opts;
      return Object.assign(providerInstance, { configuration: opts }) as unknown as object;
    }
  },
}));

const { connect } = await import("./collab");

type Cb = (arg?: unknown) => void;
const cb = (name: string): Cb => {
  const fn = captured.opts?.[name] as Cb | undefined;
  expect(fn, `connect() does not pass ${name} to the provider`).toBeTypeOf("function");
  return fn!;
};

describe("connect().onSynced", () => {
  beforeEach(() => {
    captured.opts = null;
    providerInstance.isSynced = false;
    providerInstance.authorizedScope = undefined;
  });

  it("has not fired before the provider's onSynced event, even after other connection events", () => {
    const c = connect({ url: "ws://x", docName: "d", token: "t" });
    const seen = vi.fn();
    c.onSynced(seen);
    cb("onStatus")({ status: "connected" });
    providerInstance.authorizedScope = "read-write";
    cb("onAuthenticated")();
    expect(seen, "connected + authenticated is not synced").not.toHaveBeenCalled();
  });

  it("fires an earlier subscriber once when the provider syncs", () => {
    const c = connect({ url: "ws://x", docName: "d", token: "t" });
    const seen = vi.fn();
    c.onSynced(seen);
    expect(seen).not.toHaveBeenCalled();
    cb("onSynced")();
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("fires a late subscriber immediately", () => {
    const c = connect({ url: "ws://x", docName: "d", token: "t" });
    cb("onSynced")();
    const seen = vi.fn();
    c.onSynced(seen);
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("does not fire again when the same connection re-syncs after a reconnect", () => {
    // A transient disconnect must not switch an active edit surface back to read-only.
    const c = connect({ url: "ws://x", docName: "d", token: "t" });
    const seen = vi.fn();
    c.onSynced(seen);
    cb("onSynced")();
    expect(seen).toHaveBeenCalledTimes(1);
    cb("onStatus")({ status: "disconnected" });
    cb("onStatus")({ status: "connected" });
    providerInstance.authorizedScope = "read-write";
    cb("onAuthenticated")();
    cb("onSynced")(); // the reconnect's sync on the same connection
    expect(seen, "a reconnect's re-sync must not re-fire the first-sync latch").toHaveBeenCalledTimes(1);
  });

  it("gives each new connect() call its own unsynced latch", () => {
    const c1 = connect({ url: "ws://x", docName: "d", token: "t" });
    cb("onSynced")();
    const seenOnC1 = vi.fn();
    c1.onSynced(seenOnC1);
    expect(seenOnC1, "c1 is already synced").toHaveBeenCalledTimes(1);

    const c2 = connect({ url: "ws://x", docName: "d2", token: "t" }); // page switch
    const seenOnC2 = vi.fn();
    c2.onSynced(seenOnC2);
    expect(seenOnC2, "c2 has not synced yet").not.toHaveBeenCalled();
  });
});
