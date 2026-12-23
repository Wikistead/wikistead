// Closes a guest's open connection when its share link expires. The `non_expired` OpenFGA condition
// is only checked at connect, so this schedules a close at share_links.expires_at (written once, with
// the same instant as the condition). The guest's reconnect is then refused.
import type { Extension, connectedPayload, onDisconnectPayload } from "@hocuspocus/server";
import { withTenant } from "./db.js";

// setTimeout's delay is a signed 32-bit int, so a larger value fires immediately.
export const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

export interface Timers {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

const realTimers: Timers = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/**
 * Run `fn` at the absolute time `deadlineMs`, chaining timers for deadlines beyond the platform's
 * maximum delay. Returns a cancel function. A deadline already in the past runs on the next tick.
 */
export function scheduleAt(deadlineMs: number, fn: () => void, timers: Timers = realTimers): () => void {
  let handle: unknown;
  let cancelled = false;
  const arm = () => {
    if (cancelled) return;
    const remaining = deadlineMs - timers.now();
    if (remaining <= 0) {
      fn();
      return;
    }
    handle = timers.setTimeout(arm, Math.min(remaining, MAX_TIMER_DELAY_MS));
  };
  handle = timers.setTimeout(arm, Math.max(0, Math.min(deadlineMs - timers.now(), MAX_TIMER_DELAY_MS)));
  return () => {
    cancelled = true;
    timers.clearTimeout(handle);
  };
}

/** The link's expiry as epoch ms, or null for a permanent link (or no row). */
export async function readShareLinkExpiry(tenantId: string, shareLinkId: string): Promise<number | null> {
  const rows = await withTenant(tenantId, (sql) => sql<{ expires_at: Date | null }[]>`
    SELECT expires_at FROM share_links WHERE id = ${shareLinkId}
  `);
  const at = rows[0]?.expires_at;
  return at ? at.getTime() : null;
}

interface GuestContext {
  principal?: { kind?: string };
  expiresAt?: number | null;
}

// One socket can multiplex several rooms, and Hocuspocus allows one Connection per (socket, room),
// so that pair identifies the Connection in both hooks.
const keyOf = (socketId: string, documentName: string) => `${socketId}\u0000${documentName}`;

export function makeGuestExpiryExtension(timers: Timers = realTimers): Extension {
  const pending = new Map<string, () => void>();
  return {
    extensionName: "guest-expiry",
    connected: async ({ context, socketId, documentName, connectionInstance }: connectedPayload) => {
      const ctx = context as GuestContext | undefined;
      if (ctx?.principal?.kind !== "guest" || ctx.expiresAt == null) return;
      // `connected` is not awaited by Hocuspocus. The connection may already be gone.
      if (!connectionInstance.document.hasConnection(connectionInstance)) return;
      const key = keyOf(socketId, documentName);
      pending.get(key)?.();
      pending.set(
        key,
        scheduleAt(
          ctx.expiresAt,
          () => {
            pending.delete(key);
            try {
              connectionInstance.close();
            } catch (err) {
              console.error(`[guest-expiry] close failed for ${documentName}:`, err);
            }
          },
          timers,
        ),
      );
    },
    onDisconnect: async ({ socketId, documentName }: onDisconnectPayload) => {
      const key = keyOf(socketId, documentName);
      const cancel = pending.get(key);
      if (cancel) {
        cancel();
        pending.delete(key);
      }
    },
  };
}
