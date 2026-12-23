import type { EphemeralSession } from "./collab";
import { seedEphemeralBodyOnce, ephemeralBody } from "./ephemeral-island";
import { coOccupantClientIDs, type AwarenessLike } from "./macro-presence";

// Co-edit lifecycle for one open nested text editor, independent of the DOM.
// At 2+ occupants: join a temporary room, seed once after sync, then `onBind`. Back below 2, or on
// dispose: `onUnbind(flushed)` and destroy the room. Nothing is checkpointed in between, so a crash
// while co-occupied loses edits since the room opened.

export interface CoEditDeps {
  readonly awareness: AwarenessLike;
  readonly anchor: string; // String(from), the co-occupancy key
  readonly fenceText: () => string; // current body, seeds the shared doc
  readonly connect: () => EphemeralSession;
  readonly onBind: (session: EphemeralSession) => void; // host remounts onto the shared body
  readonly onUnbind: (flushed: string) => void; // host remounts locally and writes `flushed` back
  /**
   * Room auth refused (a `CAPACITY_REASONS` value). The room opens without user action, so the host
   * should say editing is not shared.
   */
  readonly onAuthFailed?: (reason: string | undefined) => void;
}

const NOOP = () => {};

// Awareness changes on nearly every keystroke, so back off instead of re-dialing a full room.
const AUTH_FAILED_RETRY_COOLDOWN_MS = 5000;

export class IslandCoEditController {
  private session: EphemeralSession | null = null;
  private bound = false; // onBind has fired
  private disposed = false;
  private authFailedCooldownUntil = 0; // 0: no cooldown
  private readonly unsubscribe: () => void;

  constructor(private readonly deps: CoEditDeps) {
    const onChange = () => this.reconcile();
    deps.awareness.on("change", onChange);
    this.unsubscribe = () => deps.awareness.off("change", onChange);
    this.reconcile(); // bind now if already co-occupied
  }

  private coOccupied(): boolean {
    return coOccupantClientIDs(this.deps.awareness, this.deps.anchor).length >= 2;
  }

  private reconcile(): void {
    if (this.disposed) return;
    if (this.coOccupied() && !this.session && Date.now() >= this.authFailedCooldownUntil) this.spinUp();
    else if (!this.coOccupied() && this.session) this.tearDown();
  }

  private spinUp(): void {
    const session = this.deps.connect();
    this.session = session;
    // An auth failure never reaches onSynced, so drop the session or nothing retries. Use tearDown():
    // this can follow a bind, and a stale `bound` would let the next session flush an empty body.
    session.onAuthFailed((reason) => {
      if (this.disposed || this.session !== session) return;
      this.deps.onAuthFailed?.(reason);
      this.authFailedCooldownUntil = Date.now() + AUTH_FAILED_RETRY_COOLDOWN_MS;
      this.tearDown();
    });
    session.onSynced(() => {
      if (this.disposed || this.session !== session) return; // torn down while syncing
      // Read the roster after sync. The seeded flag covers a near-simultaneous double seed.
      const body = ephemeralBody(session.doc);
      seedEphemeralBodyOnce(
        session.doc,
        this.deps.awareness.clientID,
        coOccupantClientIDs(this.deps.awareness, this.deps.anchor),
        this.deps.fenceText(),
      );
      const bindNow = () => {
        if (this.disposed || this.session !== session) return;
        this.bound = true;
        this.deps.onBind(session);
      };
      if (body.length > 0) { bindNow(); return }
      // Non-seeders may sync before the seed arrives. Binding to an empty body would let a blur commit
      // it over the real text, so wait for content.
      const onBodyChange = () => {
        if (body.length === 0) return;
        this.clearPending();
        bindNow();
      };
      body.observe(onBodyChange);
      this.clearPending = () => { body.unobserve(onBodyChange); this.clearPending = NOOP };
    });
  }

  // Removes a pending wait-for-seed observer.
  private clearPending: () => void = NOOP;

  private tearDown(): void {
    const session = this.session;
    if (!session) return;
    this.session = null;
    this.clearPending();
    // Flush only if bound: an unsynced session has an empty body that would wipe the text.
    if (this.bound) {
      const flushed = ephemeralBody(session.doc).toString();
      // Only the lowest clientID flushes. Two writers would double the text.
      const present = coOccupantClientIDs(this.deps.awareness, this.deps.anchor);
      const elected = present.length === 0 || Math.min(...present) === this.deps.awareness.clientID;
      if (elected) this.deps.onUnbind(flushed);
    }
    this.bound = false;
    session.destroy();
  }

  // Editor closed: flush, tear down, stop watching.
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribe();
    this.tearDown();
  }
}
