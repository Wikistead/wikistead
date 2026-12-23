import { describe, it, expect, vi } from "vitest";
import * as Y from "yjs";
import { IslandCoEditController, type CoEditDeps } from "./island-coedit-controller";
import { ephemeralBody } from "./ephemeral-island";

// Co-edit lifecycle: spin up at two occupants, seed after sync, flush and tear down below two.

function fakeAwareness(clientID: number) {
  const states = new Map<number, Record<string, unknown>>();
  const listeners = new Set<() => void>();
  return {
    clientID,
    states,
    setLocalStateField() {},
    getStates: () => states,
    on: (_e: "change", cb: () => void) => { listeners.add(cb); },
    off: (_e: "change", cb: () => void) => { listeners.delete(cb); },
    fire: () => listeners.forEach((cb) => cb()),
    occupy: (id: number, anchor: string) => states.set(id, { macroEdit: anchor }),
    leave: (id: number) => states.delete(id),
  };
}

// Fake ephemeral session: a real Y.Doc with manual sync and auth-failure triggers and a destroy spy.
function fakeSessionFactory() {
  const created: { doc: Y.Doc; destroy: ReturnType<typeof vi.fn>; sync: () => void; failAuth: (reason?: string) => void }[] = [];
  const connect = vi.fn(() => {
    const doc = new Y.Doc();
    let onSyncedCb: (() => void) | null = null;
    let onAuthFailedCb: ((reason: string | undefined) => void) | null = null;
    const sess = {
      doc, awareness: {} as unknown,
      onSynced: (cb: () => void) => { onSyncedCb = cb; },
      onAuthFailed: (cb: (reason: string | undefined) => void) => { onAuthFailedCb = cb; },
      destroy: vi.fn(),
    };
    created.push({ doc, destroy: sess.destroy, sync: () => onSyncedCb?.(), failAuth: (reason) => onAuthFailedCb?.(reason) });
    return sess as unknown as import("./collab").EphemeralSession;
  });
  return { connect, created };
}

function mkDeps(aw: ReturnType<typeof fakeAwareness>, factory: ReturnType<typeof fakeSessionFactory>, over: Partial<CoEditDeps> = {}): CoEditDeps {
  return {
    awareness: aw,
    anchor: "10",
    fenceText: () => "graph TD",
    connect: factory.connect,
    onBind: vi.fn(),
    onUnbind: vi.fn(),
    ...over,
  };
}

describe("IslandCoEditController (co-edit lifecycle)", () => {
  it("does not spin up a session for a lone occupant", () => {
    const aw = fakeAwareness(5);
    aw.occupy(5, "10"); // only self in island 10
    const factory = fakeSessionFactory();
    const deps = mkDeps(aw, factory);
    const ctrl = new IslandCoEditController(deps);
    expect(factory.connect).not.toHaveBeenCalled();
    expect(deps.onBind).not.toHaveBeenCalled();
    ctrl.dispose();
  });

  it("spins up, seeds after sync and binds when opened into a shared island", () => {
    const aw = fakeAwareness(5); // self has the lowest clientID, so it seeds
    aw.occupy(5, "10");
    aw.occupy(9, "10"); // a peer already in the same island
    const factory = fakeSessionFactory();
    const deps = mkDeps(aw, factory);
    const ctrl = new IslandCoEditController(deps);
    expect(factory.connect).toHaveBeenCalledTimes(1); // co-occupied at construction
    expect(deps.onBind).not.toHaveBeenCalled(); // not bound until sync completes
    factory.created[0]!.sync();
    expect(deps.onBind).toHaveBeenCalledTimes(1);
    expect(ephemeralBody(factory.created[0]!.doc).toString()).toBe("graph TD"); // seeded once by the elected peer
    ctrl.dispose();
  });

  it("spins up at two occupants and flushes and tears down at one", () => {
    const aw = fakeAwareness(5);
    aw.occupy(5, "10");
    const factory = fakeSessionFactory();
    const deps = mkDeps(aw, factory);
    const ctrl = new IslandCoEditController(deps);
    expect(factory.connect).not.toHaveBeenCalled(); // lone occupant: no session

    aw.occupy(9, "10"); aw.fire(); // a 2nd peer joins
    expect(factory.connect).toHaveBeenCalledTimes(1);
    factory.created[0]!.sync();
    expect(deps.onBind).toHaveBeenCalledTimes(1);
    // a co-edit in the shared body before the peer leaves
    ephemeralBody(factory.created[0]!.doc).insert(8, " extra");

    aw.leave(9); aw.fire(); // the peer leaves
    expect(deps.onUnbind).toHaveBeenCalledTimes(1);
    expect((deps.onUnbind as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toBe("graph TD extra"); // flushed body
    expect(factory.created[0]!.destroy).toHaveBeenCalledTimes(1); // session disposed
    ctrl.dispose();
  });

  it("tears down without flushing when the peer leaves before sync", () => {
    // An unbound session's body is empty, and flushing it would wipe the fence body, so it is only destroyed.
    const aw = fakeAwareness(5);
    aw.occupy(5, "10");
    const factory = fakeSessionFactory();
    const deps = mkDeps(aw, factory);
    const ctrl = new IslandCoEditController(deps);
    aw.occupy(9, "10"); aw.fire(); // second peer joins before sync has fired
    expect(factory.connect).toHaveBeenCalledTimes(1);
    aw.leave(9); aw.fire(); // peer leaves before sync
    expect(deps.onBind).not.toHaveBeenCalled(); // never bound
    expect(deps.onUnbind).not.toHaveBeenCalled(); // no empty flush
    expect(factory.created[0]!.destroy).toHaveBeenCalledTimes(1); // session still disposed
    // a late sync after teardown must not bind a dead session either
    factory.created[0]!.sync();
    expect(deps.onBind).not.toHaveBeenCalled();
    ctrl.dispose();
  });

  it("does not flush when disposed before sync", () => {
    const aw = fakeAwareness(5);
    aw.occupy(5, "10"); aw.occupy(9, "10"); // co-occupied at construction
    const factory = fakeSessionFactory();
    const deps = mkDeps(aw, factory);
    const ctrl = new IslandCoEditController(deps);
    expect(factory.connect).toHaveBeenCalledTimes(1);
    ctrl.dispose(); // closed before the initial sync
    expect(deps.onUnbind).not.toHaveBeenCalled(); // unbound: no flush
    expect(factory.created[0]!.destroy).toHaveBeenCalledTimes(1);
  });

  // A non-seeder can sync before the seed replicates. Binding to the empty body then would let a blur
  // commit the emptiness over the fence text.
  it("waits for content before binding a non-seeder that synced early", () => {
    const aw = fakeAwareness(99);          // the peer (1) seeds instead of this client
    aw.occupy(99, "10"); aw.occupy(1, "10");
    const f = fakeSessionFactory();
    const onBind = vi.fn();
    const ctrl = new IslandCoEditController(mkDeps(aw, f, { onBind }));
    f.created[0]!.sync();                  // synced, but the seed has not arrived
    expect(ephemeralBody(f.created[0]!.doc).length, "we are not the seeder, so the body is still empty").toBe(0);
    expect(onBind, "binding to an empty body would empty the canon").not.toHaveBeenCalled();

    // the seeder's text arrives
    const body = ephemeralBody(f.created[0]!.doc);
    f.created[0]!.doc.transact(() => body.insert(0, "graph TD"));
    expect(onBind, "now there is something to bind to").toHaveBeenCalledTimes(1);
    ctrl.dispose();
  });

  it("stops waiting for a seed after teardown", () => {
    const aw = fakeAwareness(99);
    aw.occupy(99, "10"); aw.occupy(1, "10");
    const f = fakeSessionFactory();
    const onBind = vi.fn();
    const onUnbind = vi.fn();
    const ctrl = new IslandCoEditController(mkDeps(aw, f, { onBind, onUnbind }));
    f.created[0]!.sync();                  // waiting for the seed
    aw.leave(1); aw.fire();                // the peer leaves while we wait
    expect(onUnbind, "never bound ⇒ no empty flush (the shipped guard)").not.toHaveBeenCalled();

    const body = ephemeralBody(f.created[0]!.doc);
    f.created[0]!.doc.transact(() => body.insert(0, "late"));
    expect(onBind, "a late seed must not resurrect a dead session's bind").not.toHaveBeenCalled();
    ctrl.dispose();
  });

  it("does not double-spin-up while a session is already live", () => {
    const aw = fakeAwareness(5);
    aw.occupy(5, "10"); aw.occupy(9, "10");
    const factory = fakeSessionFactory();
    const ctrl = new IslandCoEditController(mkDeps(aw, factory));
    aw.occupy(7, "10"); aw.fire(); // a third peer joins
    expect(factory.connect).toHaveBeenCalledTimes(1); // not reconnected
    ctrl.dispose();
  });

  // The room opens without any user action, so a refusal has to be surfaced.
  it("a capacity refusal notifies the host with the reason", () => {
    const aw = fakeAwareness(5);
    aw.occupy(5, "10"); aw.occupy(9, "10");
    const factory = fakeSessionFactory();
    const onAuthFailed = vi.fn();
    const ctrl = new IslandCoEditController(mkDeps(aw, factory, { onAuthFailed }));
    factory.created[0]!.failAuth("tenant_open_document_limit");
    expect(onAuthFailed).toHaveBeenCalledWith("tenant_open_document_limit");
    expect(factory.created[0]!.destroy, "the dead session must not linger").toHaveBeenCalledTimes(1);
    ctrl.dispose();
  });

  // reconcile() runs on every awareness change, i.e. on almost every keystroke of any co-occupant.
  // Without a cooldown a full room would be re-dialed on each one.
  it("waits for a cooldown before retrying after a refusal", () => {
    vi.useFakeTimers();
    try {
      const aw = fakeAwareness(5);
      aw.occupy(5, "10"); aw.occupy(9, "10");
      const factory = fakeSessionFactory();
      const ctrl = new IslandCoEditController(mkDeps(aw, factory));
      factory.created[0]!.failAuth("tenant_open_document_limit");
      expect(factory.connect).toHaveBeenCalledTimes(1);
      // awareness churn right after the refusal does not re-dial
      aw.occupy(7, "10"); aw.fire();
      expect(factory.connect, "immediate retry must be throttled").toHaveBeenCalledTimes(1);
      aw.leave(7); aw.fire(); // more churn, still within the cooldown window
      expect(factory.connect).toHaveBeenCalledTimes(1);
      ctrl.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears state after a refusal so a later co-occupancy can retry", () => {
    // A refused room never syncs, so a stale `session` would block every later spinUp().
    vi.useFakeTimers();
    try {
      const aw = fakeAwareness(5);
      aw.occupy(5, "10"); aw.occupy(9, "10");
      const factory = fakeSessionFactory();
      const ctrl = new IslandCoEditController(mkDeps(aw, factory));
      factory.created[0]!.failAuth("tenant_open_document_limit");
      expect(factory.connect).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(5001); // past the retry cooldown
      // a third peer joining re-runs reconcile()
      aw.occupy(7, "10"); aw.fire();
      expect(factory.connect, "a second attempt must be possible once the dead session was cleared and the cooldown elapsed").toHaveBeenCalledTimes(2);
      ctrl.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("neither flushes nor binds when refused before binding", () => {
    const aw = fakeAwareness(5);
    aw.occupy(5, "10"); aw.occupy(9, "10");
    const factory = fakeSessionFactory();
    const deps = mkDeps(aw, factory);
    const ctrl = new IslandCoEditController(deps);
    factory.created[0]!.failAuth("tenant_open_document_limit");
    expect(deps.onBind).not.toHaveBeenCalled();
    expect(deps.onUnbind).not.toHaveBeenCalled();
    ctrl.dispose();
  });

  // A bound session cut off mid-edit (any auth failure, e.g. token expiry) must reset `bound`.
  // Otherwise the next session inherits it and an early teardown flushes its empty body over the text.
  it("resets bound after a refusal so the next session does not flush empty", () => {
    vi.useFakeTimers();
    try {
      const aw = fakeAwareness(5);
      aw.occupy(5, "10"); aw.occupy(9, "10");
      const factory = fakeSessionFactory();
      const deps = mkDeps(aw, factory);
      const ctrl = new IslandCoEditController(deps);
      factory.created[0]!.sync(); // this session binds successfully
      expect(deps.onBind).toHaveBeenCalledTimes(1);
      factory.created[0]!.failAuth("tenant_open_document_limit"); // then gets cut off
      expect(factory.created[0]!.destroy).toHaveBeenCalledTimes(1);
      // tearDown() flushes the first session's bound content, as an occupancy drop would.
      expect(deps.onUnbind).toHaveBeenCalledTimes(1);
      expect(deps.onUnbind).toHaveBeenCalledWith("graph TD");

      vi.advanceTimersByTime(5001);
      aw.occupy(7, "10"); aw.fire(); // a later co-occupancy spins up a second session
      expect(factory.connect).toHaveBeenCalledTimes(2);

      aw.leave(9); aw.leave(7); aw.fire(); // occupancy drops before it syncs
      expect(deps.onUnbind, "session #2 was never bound, so it must not flush").toHaveBeenCalledTimes(1);
      expect(factory.created[1]!.destroy).toHaveBeenCalledTimes(1);
      ctrl.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("works without an onAuthFailed callback", () => {
    const aw = fakeAwareness(5);
    aw.occupy(5, "10"); aw.occupy(9, "10");
    const factory = fakeSessionFactory();
    const ctrl = new IslandCoEditController(mkDeps(aw, factory)); // no onAuthFailed override
    expect(() => factory.created[0]!.failAuth("tenant_open_document_limit")).not.toThrow();
    ctrl.dispose();
  });

  it("flushes and destroys the session when disposed while bound", () => {
    const aw = fakeAwareness(5);
    aw.occupy(5, "10"); aw.occupy(9, "10");
    const factory = fakeSessionFactory();
    const deps = mkDeps(aw, factory);
    const ctrl = new IslandCoEditController(deps);
    factory.created[0]!.sync();
    ctrl.dispose();
    expect(deps.onUnbind).toHaveBeenCalledTimes(1); // flushed on close
    expect(factory.created[0]!.destroy).toHaveBeenCalledTimes(1);
  });
});
