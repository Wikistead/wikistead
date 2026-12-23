// A reconnect refused with ACCESS_DENIED_REASON (access removed while connected), driven through the
// provider's callbacks and toastReason.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { toastReason } from "./useNotLiveToast";

interface FakeProvider { opts: Record<string, unknown>; authorizedScope: string | undefined }
const instances: FakeProvider[] = [];

vi.mock("@hocuspocus/provider", () => ({
  WebSocketStatus: { Connecting: "connecting", Connected: "connected", Disconnected: "disconnected" },
  HocuspocusProviderWebsocket: class { destroy = vi.fn(); },
  HocuspocusProvider: class {
    awareness: unknown = null;
    authorizedScope: string | undefined = undefined;
    on = vi.fn();
    off = vi.fn();
    destroy = vi.fn();
    isSynced = false;
    opts: Record<string, unknown>;
    constructor(opts: Record<string, unknown>) {
      this.opts = opts;
      instances.push(this as unknown as FakeProvider);
    }
  },
}));

const { connect } = await import("./collab");
type Cb = (arg?: unknown) => void;
const cb = (opts: Record<string, unknown>, name: string) => opts[name] as Cb;

beforeEach(() => { instances.length = 0; });

function liveThenRefused(reason: string) {
  const seen: { live: boolean; reason: string | null }[] = [];
  connect({ url: "ws://x", docName: "d", token: "t", onLiveness: (s) => seen.push(s) });
  const p = instances[0]!;
  cb(p.opts, "onStatus")({ status: "connected" });
  p.authorizedScope = "read-write";
  cb(p.opts, "onAuthenticated")();
  cb(p.opts, "onSynced")();
  expect(seen.at(-1)).toEqual({ live: true, reason: null });
  // The server closes the connection, then the provider reconnects and is refused.
  cb(p.opts, "onStatus")({ status: "disconnected" });
  cb(p.opts, "onOpen")();
  cb(p.opts, "onStatus")({ status: "connected" });
  cb(p.opts, "onAuthenticationFailed")({ reason });
  return { seen, p };
}

describe("a reconnect refused because access was removed", () => {
  it("reports 'read-only' (you can no longer edit this page), not 'unauthenticated'", () => {
    const { seen } = liveThenRefused("access_denied");
    expect(seen.at(-1)).toEqual({ live: false, reason: "read-only" });
  });

  it("is shown immediately, even with nothing unsent", () => {
    const { seen } = liveThenRefused("access_denied");
    expect(toastReason({ canEdit: true, reason: seen.at(-1)!.reason as never, unsynced: false })).toBe("read-only");
  });

  it("reports other refusals (an expired token) as 'unauthenticated'", () => {
    const { seen } = liveThenRefused("permission-denied");
    expect(seen.at(-1)).toEqual({ live: false, reason: "unauthenticated" });
  });

  it("is cleared by a later successful reconnect", () => {
    const { seen, p } = liveThenRefused("access_denied");
    cb(p.opts, "onOpen")();
    p.authorizedScope = "read-write";
    cb(p.opts, "onAuthenticated")();
    cb(p.opts, "onSynced")();
    expect(seen.at(-1)).toEqual({ live: true, reason: null });
  });
});
