// connect() drives the unsynced latch from local Y.Doc updates (not the provider's counter), ignores
// remote updates, and detaches both listeners on teardown. The rule is in unsynced-latch.test.ts.
import { describe, it, expect, vi, beforeEach } from "vitest";
import * as Y from "yjs";

const captured: { opts: Record<string, unknown> | null } = { opts: null };
type Handler = (...a: never[]) => void;
const handlers = new Map<string, Set<Handler>>();
const providerInstance = {
  awareness: null,
  authorizedScope: undefined as string | undefined,
  on: vi.fn((ev: string, fn: Handler) => {
    if (!handlers.has(ev)) handlers.set(ev, new Set());
    handlers.get(ev)!.add(fn);
  }),
  off: vi.fn((ev: string, fn: Handler) => { handlers.get(ev)?.delete(fn); }),
  destroy: vi.fn(),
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

/** Fire the provider's `unsyncedChanges` event, which is what clears the latch. */
const emitUnsynced = (n: number) => handlers.get("unsyncedChanges")?.forEach((fn) => (fn as (n: number) => void)(n));
const cb = (name: string) => captured.opts?.[name] as (arg?: unknown) => void;

function open() {
  const seen: boolean[] = [];
  const c = connect({ url: "ws://x", docName: "d", token: "t", onUnsyncedChanges: (v) => seen.push(v) });
  return { c, seen };
}
/** Bring the connection all the way to live, the way the provider's events would. */
function goLive() {
  cb("onStatus")({ status: "connected" });
  providerInstance.authorizedScope = "read-write";
  cb("onAuthenticated")();
  cb("onSynced")();
}

describe("connect() drives the unsynced latch", () => {
  beforeEach(() => {
    handlers.clear();
    providerInstance.authorizedScope = undefined;
  });

  it("a socket open with no local edit reports nothing, even though the counter says 1", () => {
    // The provider resets its counter to 1 on every socket open.
    const { seen } = open();
    emitUnsynced(1);
    expect(seen, "a reader who has typed nothing must not be told their changes are unsaved").toEqual([]);
  });

  it("reports a local edit while the socket is down", () => {
    const { c, seen } = open();
    c.ytext.insert(0, "typed while offline");
    expect(seen).toEqual([true]);
  });

  it("an update that arrived from the server is not this client's unsent edit", () => {
    // Same check as the provider's documentUpdateHandler: origin === provider means remote.
    const { c, seen } = open();
    const remote = new Y.Doc();
    remote.getText("content").insert(0, "someone else typed this");
    Y.applyUpdate(c.doc, Y.encodeStateAsUpdate(remote), c.provider);
    expect(c.ytext.toString(), "the remote update was applied").toBe("someone else typed this");
    expect(seen, "a remote update is not an unsent local edit").toEqual([]);
  });

  it("clears on the provider's ack, which the handshake alone never does", () => {
    const { c, seen } = open();
    c.ytext.insert(0, "x");
    emitUnsynced(1); // reconnect handshake resets to 1
    expect(seen).toEqual([true]);
    emitUnsynced(0); // ack
    expect(seen).toEqual([true, false]);
  });

  it("nothing is reported while the connection is live, however much is typed", () => {
    // Each report re-renders the host, which interferes with presence.
    const { c, seen } = open();
    goLive();
    for (let i = 0; i < 100; i++) {
      c.ytext.insert(0, "a");
      emitUnsynced(1);
      emitUnsynced(0);
    }
    expect(seen, "live typing produced host notifications").toEqual([]);
  });

  it("teardown detaches both listeners", () => {
    const { c, seen } = open();
    // Arm the latch so a leftover listener would report something.
    c.ytext.insert(0, "x");
    expect(seen, "precondition: the doc listener is attached and armed").toEqual([true]);
    c.disconnect();
    expect(handlers.get("unsyncedChanges")?.size ?? 0, "the provider listener is detached").toBe(0);
    // An ack reaching a still-attached listener would push `false`.
    emitUnsynced(0);
    expect(seen, "an ack after teardown must reach nothing").toEqual([true]);
  });
});
