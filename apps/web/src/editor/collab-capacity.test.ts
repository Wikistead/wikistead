// Open-document cap refusals in connect() and connectEphemeral(), driven through a mocked provider.
// A capacity refusal keeps the socket open, so clearing happens on onOpen. onDisconnect never fires.
import { describe, it, expect, vi, beforeEach } from "vitest";

interface FakeProvider {
  opts: Record<string, unknown>;
  awareness: unknown;
  authorizedScope: string | undefined;
  isSynced: boolean;
}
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

const { connect, connectEphemeral } = await import("./collab");

type Cb = (arg?: unknown) => void;
const cbOf = (opts: Record<string, unknown>, name: string): Cb => {
  const fn = opts[name] as Cb | undefined;
  expect(fn, `provider was not given ${name}`).toBeTypeOf("function");
  return fn!;
};

beforeEach(() => {
  instances.length = 0;
});

describe("reports a capacity refusal from connect() and clears it on a later reconnect", () => {
  it("reports 'at-capacity' for the capacity reason", () => {
    const seen: { live: boolean; reason: string | null }[] = [];
    connect({ url: "ws://x", docName: "d", token: "t", onLiveness: (s) => seen.push(s) });
    const opts = instances[0]!.opts;
    cbOf(opts, "onStatus")({ status: "connected" });
    cbOf(opts, "onAuthenticationFailed")({ reason: "tenant_open_document_limit" });
    expect(seen.at(-1)).toEqual({ live: false, reason: "at-capacity" });
  });

  it("reports 'at-capacity' for the guest cap reason", () => {
    const seen: { live: boolean; reason: string | null }[] = [];
    connect({ url: "ws://x", docName: "d", token: "t", onLiveness: (s) => seen.push(s) });
    const opts = instances[0]!.opts;
    cbOf(opts, "onStatus")({ status: "connected" });
    cbOf(opts, "onAuthenticationFailed")({ reason: "tenant_guest_open_document_limit" });
    expect(seen.at(-1)).toEqual({ live: false, reason: "at-capacity" });
  });

  it("reports 'unauthenticated' for any other reason", () => {
    const seen: { live: boolean; reason: string | null }[] = [];
    connect({ url: "ws://x", docName: "d", token: "t", onLiveness: (s) => seen.push(s) });
    const opts = instances[0]!.opts;
    cbOf(opts, "onStatus")({ status: "connected" });
    cbOf(opts, "onAuthenticationFailed")({ reason: "expired" });
    expect(seen.at(-1)).toEqual({ live: false, reason: "unauthenticated" });
  });

  it("clears the reason on reconnect without a disconnect event", () => {
    const seen: { live: boolean; reason: string | null }[] = [];
    connect({ url: "ws://x", docName: "d", token: "t", onLiveness: (s) => seen.push(s) });
    const provider = instances[0]!;
    const opts = provider.opts;

    cbOf(opts, "onStatus")({ status: "connected" });
    cbOf(opts, "onAuthenticationFailed")({ reason: "tenant_open_document_limit" });
    expect(seen.at(-1)!.reason, "refused at the cap").toBe("at-capacity");

    // A slot frees: onOpen, then the handshake runs again on the same socket.
    cbOf(opts, "onOpen")();
    cbOf(opts, "onStatus")({ status: "connected" });
    expect(seen.at(-1)!.reason, "atCapacity cleared by onOpen; not yet authenticated again").toBe("unauthenticated");
    provider.authorizedScope = "read-write";
    cbOf(opts, "onAuthenticated")();
    cbOf(opts, "onSynced")();
    expect(seen.at(-1), "no stale at-capacity banner survives a successful reconnect").toEqual({ live: true, reason: null });
  });

  it("sets the reason again on a second refusal after a clear", () => {
    const seen: { live: boolean; reason: string | null }[] = [];
    connect({ url: "ws://x", docName: "d", token: "t", onLiveness: (s) => seen.push(s) });
    const opts = instances[0]!.opts;
    cbOf(opts, "onStatus")({ status: "connected" });
    cbOf(opts, "onAuthenticationFailed")({ reason: "tenant_open_document_limit" });
    cbOf(opts, "onOpen")();
    cbOf(opts, "onAuthenticationFailed")({ reason: "tenant_open_document_limit" });
    expect(seen.at(-1)!.reason).toBe("at-capacity");
  });
});

describe("connectEphemeral() surfaces its own capacity refusal via onAuthFailed", () => {
  it("fires onAuthFailed with the capacity reason", () => {
    const session = connectEphemeral({ url: "ws://x", docName: "t:x:p:y", anchor: "10", token: "t" });
    const opts = instances[0]!.opts;
    const seen: (string | undefined)[] = [];
    session.onAuthFailed((reason) => seen.push(reason));
    cbOf(opts, "onAuthenticationFailed")({ reason: "tenant_open_document_limit" });
    expect(seen).toEqual(["tenant_open_document_limit"]);
  });

  it("does not replay the refusal to a callback registered afterwards", () => {
    const session = connectEphemeral({ url: "ws://x", docName: "t:x:p:y", anchor: "11", token: "t" });
    const opts = instances[0]!.opts;
    cbOf(opts, "onAuthenticationFailed")({ reason: "tenant_open_document_limit" });
    const seen: (string | undefined)[] = [];
    session.onAuthFailed((reason) => seen.push(reason));
    expect(seen).toEqual([]);
  });

  it("does not fire for a session that is never refused", () => {
    const session = connectEphemeral({ url: "ws://x", docName: "t:x:p:y", anchor: "12", token: "t" });
    const seen: (string | undefined)[] = [];
    session.onAuthFailed((reason) => seen.push(reason));
    expect(seen).toEqual([]);
  });
});
