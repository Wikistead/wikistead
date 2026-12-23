// @vitest-environment happy-dom
// connect() registers a reconnect function for this document and unregisters it on teardown.
import { describe, it, expect, vi, beforeEach } from "vitest";

const captured: { opts: Record<string, unknown> | null } = { opts: null };
const providerInstance = {
  awareness: null,
  authorizedScope: undefined as string | undefined,
  on: vi.fn(), off: vi.fn(), destroy: vi.fn(), connect: vi.fn(), disconnect: vi.fn(),
};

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

describe("connect() registerReconnect", () => {
  let registered: ((() => void) | null)[];

  beforeEach(() => {
    registered = [];
    providerInstance.connect.mockClear();
  });

  it("registers a function that reconnects this document", () => {
    const c = connect({ url: "ws://x", docName: "d", token: "t", registerReconnect: (fn) => registered.push(fn) });
    expect(registered.filter(Boolean).length, "the session was handed nothing to knock with").toBe(1);
    registered.find(Boolean)!();
    expect(providerInstance.connect).toHaveBeenCalledTimes(1);
    c.disconnect();
  });

  it("unregisters it on teardown", () => {
    const c = connect({ url: "ws://x", docName: "d", token: "t", registerReconnect: (fn) => registered.push(fn) });
    c.disconnect();
    expect(registered.at(-1), "a delay firing after teardown would reconnect a discarded provider").toBeNull();
  });

  it("is optional", () => {
    expect(() => connect({ url: "ws://x", docName: "d", token: "t" }).disconnect()).not.toThrow();
  });
});
