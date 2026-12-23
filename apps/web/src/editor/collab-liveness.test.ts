// connect() forwards the provider's connection events to onLiveness (the rule itself is covered by
// liveness.test.ts). The provider is mocked so the read-only case, which emits no event, can be driven.
import { describe, it, expect, vi, beforeEach } from "vitest";

const captured: { opts: Record<string, unknown> | null } = { opts: null };
const providerInstance = { awareness: null, authorizedScope: undefined as string | undefined, on: vi.fn(), off: vi.fn(), destroy: vi.fn() };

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

describe("connect() passes the provider's reports through", () => {
  let seen: { live: boolean; reason: string | null }[];

  beforeEach(() => {
    seen = [];
    providerInstance.authorizedScope = undefined;
    connect({ url: "ws://x", docName: "d", token: "t", onLiveness: (s) => seen.push(s as never) });
  });

  it("starts as not live", () => {
    expect(seen[0]).toEqual({ live: false, reason: "connecting" });
  });

  it("reaches live only after the server says read-write", () => {
    cb("onStatus")({ status: "connected" });
    providerInstance.authorizedScope = "read-write";
    cb("onAuthenticated")();
    expect(seen.at(-1)!.live, "synced has not arrived yet").toBe(false);
    cb("onSynced")();
    expect(seen.at(-1)).toEqual({ live: true, reason: null });
  });

  it("a read-only connection completes every step and is never live", () => {
    // The server accepts the token and syncs but discards updates. Only the scope shows it.
    cb("onStatus")({ status: "connected" });
    providerInstance.authorizedScope = "readonly";
    cb("onAuthenticated")();
    cb("onSynced")();
    expect(seen.at(-1)).toEqual({ live: false, reason: "read-only" });
  });

  it("a refused token is reported as unauthenticated, not as reconnecting", () => {
    cb("onStatus")({ status: "connected" });
    cb("onAuthenticationFailed")({ reason: "expired" });
    expect(seen.at(-1)).toEqual({ live: false, reason: "unauthenticated" });
  });

  it("a dropped socket is not live", () => {
    cb("onStatus")({ status: "connected" });
    providerInstance.authorizedScope = "read-write";
    cb("onAuthenticated")();
    cb("onSynced")();
    expect(seen.at(-1)!.live).toBe(true);
    cb("onStatus")({ status: "disconnected" });
    expect(seen.at(-1)).toEqual({ live: false, reason: "connecting" });
  });

  it("is not live after the socket returns until it authenticates again", () => {
    // The previous connection's auth must not carry over, since the token may be refused this time.
    cb("onStatus")({ status: "connected" });
    providerInstance.authorizedScope = "read-write";
    cb("onAuthenticated")();
    cb("onSynced")();
    cb("onStatus")({ status: "disconnected" });
    cb("onStatus")({ status: "connected" });
    expect(seen.at(-1), "a returning socket must not inherit the last connection's permission")
      .toEqual({ live: false, reason: "unauthenticated" });
  });

  it("reports only on change", () => {
    cb("onStatus")({ status: "connected" });
    providerInstance.authorizedScope = "read-write";
    cb("onAuthenticated")();
    cb("onSynced")();
    const n = seen.length;
    cb("onSynced")();
    cb("onSynced")();
    cb("onAuthenticated")();
    expect(seen.length, "a repeated event re-notified subscribers").toBe(n);
  });
});
