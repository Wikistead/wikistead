import * as Y from "yjs";
import { HocuspocusProvider, HocuspocusProviderWebsocket, WebSocketStatus } from "@hocuspocus/provider";
import { isLive, notLiveReason, CAPACITY_REASONS, ACCESS_DENIED_REASON, type AuthorizedScope, type LivenessInputs, type NotLiveReason } from "./liveness";
import { createUnsyncedLatch } from "./unsyncedSignal";

/** What a subscriber is told when the connection's state changes. */
export interface Liveness {
  live: boolean;
  reason: NotLiveReason | null;
}

// docName must match the server: "t:<tenantId>:p:<pageId>". token is a member OIDC or guest share
// token.
export function connect(opts: {
  url: string;
  docName: string;
  // A getter runs on every connection, so a renewed guest token is used without rebuilding the Y.Doc
  // (which would lose offline edits).
  token: string | (() => Promise<string>);
  // Fires when whether edits reach the server changes.
  onLiveness?: (state: Liveness) => void;
  // Fires when "a local edit has not reached the server" flips. See unsyncedSignal.ts.
  onUnsyncedChanges?: (unsynced: boolean) => void;
  // Receives a reconnect function (null on teardown). The provider does not retry after a permission
  // denial, and the caller's backoff must outlive the provider.
  registerReconnect?: (fn: (() => void) | null) => void;
}) {
  const doc = new Y.Doc();
  // Own the socket: given a `url`, the provider creates one that destroy() leaves open and
  // reconnecting.
  const socket = new HocuspocusProviderWebsocket({ url: opts.url });
  // Tracked here: the provider's `authorizedScope` survives a disconnect.
  const state: LivenessInputs = { connected: false, authenticated: false, authorizedScope: undefined, synced: false, atCapacity: false };
  let lastLive: boolean | null = null;
  let lastReason: NotLiveReason | null = null;
  // Before the provider, whose constructor can fire onStatus synchronously.
  const unsynced = createUnsyncedLatch((v) => opts.onUnsyncedChanges?.(v));
  // Editor.tsx stays read-only until the first sync, so nothing merges into an empty Y.Text.
  const firstSyncLatch = makeSyncedLatch();
  const report = () => {
    const live = isLive(state);
    const reason = notLiveReason(state);
    // Changes only. `synced` is re-announced on every reconnect.
    if (live === lastLive && reason === lastReason) return;
    lastLive = live;
    lastReason = reason;
    unsynced.noteLive(live);
    opts.onLiveness?.({ live, reason });
  };

  let provider: HocuspocusProvider;
  provider = new HocuspocusProvider({
    websocketProvider: socket,
    name: opts.docName,
    document: doc,
    token: opts.token,
    // Cleared on open. An auth refusal keeps the socket open, so a retry has no
    // disconnect event.
    onOpen: () => {
      state.atCapacity = false;
      state.accessDenied = false;
    },
    onStatus: ({ status }) => {
      state.connected = status === WebSocketStatus.Connected;
      // A dropped socket invalidates the old auth, and the token may be refused on reconnect.
      if (!state.connected) {
        state.authenticated = false;
        state.authorizedScope = undefined;
        state.synced = false;
      }
      report();
    },
    onAuthenticated: () => {
      // The scope is only current on the provider at this moment.
      state.authenticated = true;
      state.authorizedScope = provider.authorizedScope as AuthorizedScope;
      report();
    },
    onAuthenticationFailed: (payload: { reason?: string }) => {
      // The provider keeps the socket open here, so record the refusal. Showing "reconnecting" would be wrong
      // for a token that will be refused again.
      state.authenticated = false;
      state.authorizedScope = undefined;
      state.synced = false;
      // `.reason` is all the server's refusal forwards.
      state.atCapacity = CAPACITY_REASONS.has(payload?.reason ?? '');
      // Periodic re-authorization closes a user who lost access, and the reconnect is refused with this.
      state.accessDenied = payload?.reason === ACCESS_DENIED_REASON;
      report();
    },
    onSynced: () => {
      state.synced = true;
      firstSyncLatch.markSynced();
      report();
    },
    onDisconnect: () => {
      state.connected = false;
      state.authenticated = false;
      state.authorizedScope = undefined;
      state.synced = false;
      report();
    },
  });
  // The provider may have synced before the callback could see it.
  if (provider.isSynced) firstSyncLatch.markSynced();
  // Local updates only (the provider's counter resets on each socket open).
  const onDocUpdate = (_update: Uint8Array, origin: unknown) => {
    if (origin !== provider) unsynced.noteLocalUpdate();
  };
  doc.on("update", onDocUpdate);
  // The provider's ack count is reliable for clearing.
  const onUnsyncedCount = (n: number) => unsynced.noteAck(n);
  provider.on("unsyncedChanges", onUnsyncedCount);
  // Not live until an event says so.
  report();
  // The canonical Y.Text every surface binds to.
  const ytext = doc.getText("content");

  // Presence first (no ghost cursor), then provider, socket and doc.
  const disconnect = () => {
    // Unregister first so a scheduled reconnect can't revive a discarded provider.
    opts.registerReconnect?.(null);
    doc.off("update", onDocUpdate);
    provider.off("unsyncedChanges", onUnsyncedCount);
    try {
      provider.awareness?.setLocalState(null);
    } catch {
      /* awareness already gone */
    }
    provider.destroy();
    socket.destroy();
    doc.destroy();
  };

  opts.registerReconnect?.(() => provider.connect());
  return {
    doc,
    provider,
    socket,
    ytext,
    disconnect,
    // Fires once after the initial sync, or immediately if it has already happened.
    onSynced: (cb: () => void) => firstSyncLatch.onSynced(cb),
  };
}

// One-shot "synced" latch. Late subscribers fire immediately. Islands seed shared content only
// after sync, so a late joiner can't re-seed.
export interface SyncedLatch {
  readonly synced: boolean;
  markSynced(): void;
  onSynced(cb: () => void): void;
}
export function makeSyncedLatch(): SyncedLatch {
  let synced = false;
  let waiters: (() => void)[] = [];
  return {
    get synced() { return synced; },
    markSynced() {
      if (synced) return;
      synced = true;
      const fire = waiters;
      waiters = [];
      for (const cb of fire) cb();
    },
    onSynced(cb: () => void) {
      if (synced) cb();
      else waiters.push(cb);
    },
  };
}

// Non-persisted room `<docName>:x:<anchor>` for co-editing a macro. The server requires page edit
// access. Content is written back to the page on close.
export interface EphemeralSession {
  doc: Y.Doc;
  awareness: HocuspocusProvider["awareness"];
  onSynced: (cb: () => void) => void;
  // Fires with the refusal reason (e.g. a capacity cap). There is no liveness here, so the caller
  // shows its own notice.
  onAuthFailed: (cb: (reason: string | undefined) => void) => void;
  destroy: () => void;
}
export function connectEphemeral(opts: { url: string; docName: string; anchor: string; token: string | (() => Promise<string>) }): EphemeralSession {
  const doc = new Y.Doc();
  const socket = new HocuspocusProviderWebsocket({ url: opts.url });
  const latch = makeSyncedLatch();
  let authFailedCb: ((reason: string | undefined) => void) | undefined;
  let provider: HocuspocusProvider;
  provider = new HocuspocusProvider({
    websocketProvider: socket,
    name: `${opts.docName}:x:${opts.anchor}`,
    document: doc,
    token: opts.token,
    onSynced: () => latch.markSynced(),
    onAuthenticationFailed: (payload: { reason?: string }) => authFailedCb?.(payload?.reason),
  });
  if (provider.isSynced) latch.markSynced(); // may have synced already
  const destroy = () => {
    try { provider.awareness?.setLocalState(null); } catch { /* gone */ }
    provider.destroy();
    socket.destroy();
    doc.destroy();
  };
  return {
    doc, awareness: provider.awareness, onSynced: (cb) => latch.onSynced(cb),
    onAuthFailed: (cb) => { authFailedCb = cb; },
    destroy,
  };
}
