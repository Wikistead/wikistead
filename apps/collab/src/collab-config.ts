// The Hocuspocus configuration, shared by the server (index.ts) and the tests that exercise it.
// The open-document cap is appended after the overridable `deps.extensions` list, so a test that
// swaps in stand-ins for Database/Redis can never drop the cap.
import type IORedis from "ioredis";
import type { Extension } from "@hocuspocus/server";
import { Hocuspocus } from "@hocuspocus/server";
import { Database } from "@hocuspocus/extension-database";
import { parseDocName } from "./authenticate.js";
import { makeOnAuthenticate } from "./on-authenticate.js";
import { loadYdoc, storeYdoc, compactIfBloated } from "./ydoc.js";
import { makeGuestExpiryExtension } from "./guest-expiry.js";
import { captureExtensionErrors, captureHookErrors } from "./hook-capture.js";
import { PageRedis, assertUnloadGuard, installUnloadGuard, unloadGuardExtension } from "./unload-guard.js";
import { makeReauthExtension } from "./reauth.js";

// Read on every `makeCollabConfig()` call so tests can vary it.
// `isSafeInteger` is used because `Number.isInteger(1e20)` is true.
const TENANT_OPEN_DOC_MAX = 100_000; // sanity ceiling against operator typos
export function tenantMaxOpenDocs(): number | null {
  const raw = process.env.TENANT_MAX_OPEN_DOCS;
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0 || n > TENANT_OPEN_DOC_MAX) {
    console.warn(
      `TENANT_MAX_OPEN_DOCS=${JSON.stringify(raw)} is not a positive integer up to ${TENANT_OPEN_DOC_MAX} — ignoring, no limit is enforced`,
    );
    return null;
  }
  return n;
}

// An absolute guest limit, independent of TENANT_MAX_OPEN_DOCS (either may be set without the other).
export function tenantGuestMaxOpenDocs(): number | null {
  const raw = process.env.TENANT_GUEST_MAX_OPEN_DOCS;
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0 || n > TENANT_OPEN_DOC_MAX) {
    console.warn(
      `TENANT_GUEST_MAX_OPEN_DOCS=${JSON.stringify(raw)} is not a positive integer up to ${TENANT_OPEN_DOC_MAX} — ignoring, no guest sub-cap is enforced`,
    );
    return null;
  }
  return n;
}

// The count is kept here because Hocuspocus's own state cannot provide it: `documents` holds only
// fully loaded documents (a concurrent burst all pass), and `loadingDocuments` already contains the
// caller's own entry (over-rejects). The check and increment run with no `await` between them, so
// run-to-completion makes them atomic. Both limits live in one extension to keep that argument in
// one function body. A factory so each server instance gets its own counters.
export function makeCapExtension(limit: number | null, guestLimit: number | null = null): Extension {
  const openSlotsByTenant = new Map<string, number>();
  const guestSlotsByTenant = new Map<string, number>();
  // Live guest reservations by documentName (one `onCreateDocument` per resident room). Not keyed
  // by socketId: one WebSocket can multiplex many rooms.
  const guestReservationByDoc = new Map<string, { socketId: string; tenantId: string }>();

  if (guestLimit != null && limit != null && guestLimit >= limit) {
    // Not an error: the tenant-wide check runs first, so the guest cap would never apply.
    console.warn(
      `TENANT_GUEST_MAX_OPEN_DOCS=${guestLimit} is not below TENANT_MAX_OPEN_DOCS=${limit} — the guest sub-cap can never bind before the tenant-wide cap already refuses; consider lowering it.`,
    );
  }

  // Idempotent. Called from onDisconnect and from afterUnloadDocument, which is the only release
  // path when `onLoadDocument` throws (no connection is built, so onDisconnect never fires).
  // `matchSocketId` keeps another connection leaving the same room from releasing the creator's slot.
  function releaseGuestSlot(documentName: string, matchSocketId?: string): void {
    const entry = guestReservationByDoc.get(documentName);
    if (!entry) return;
    if (matchSocketId !== undefined && entry.socketId !== matchSocketId) return;
    guestReservationByDoc.delete(documentName);
    const current = guestSlotsByTenant.get(entry.tenantId) ?? 0;
    if (current <= 1) guestSlotsByTenant.delete(entry.tenantId);
    else guestSlotsByTenant.set(entry.tenantId, current - 1);
  }

  return {
    // Counts rooms, so ephemeral ones (e.g. an open Excalidraw modal) take a slot too.
    // `context` is undefined on the MCP path, so MCP rooms count toward the tenant cap only.
    onCreateDocument: async ({
      documentName,
      context,
      socketId,
    }: {
      documentName: string;
      context: unknown;
      socketId: string;
    }) => {
      const isGuest = (context as { principal?: { kind?: string } } | undefined)?.principal?.kind === "guest";
      if (limit == null && !(isGuest && guestLimit != null)) return;
      const { tenantId } = parseDocName(documentName);

      // Both checks run before either reservation is committed, so this span must not `await`.
      if (limit != null) {
        const current = openSlotsByTenant.get(tenantId) ?? 0;
        if (current >= limit) {
          // `.reason` is the only field the client receives (onAuthenticationFailed).
          throw Object.assign(new Error("tenant open-document limit reached"), {
            reason: "tenant_open_document_limit",
          });
        }
      }
      if (isGuest && guestLimit != null) {
        const currentGuest = guestSlotsByTenant.get(tenantId) ?? 0;
        if (currentGuest >= guestLimit) {
          throw Object.assign(new Error("guest open-document limit reached"), {
            reason: "tenant_guest_open_document_limit",
          });
        }
      }

      if (limit != null) openSlotsByTenant.set(tenantId, (openSlotsByTenant.get(tenantId) ?? 0) + 1);
      if (isGuest && guestLimit != null) {
        guestSlotsByTenant.set(tenantId, (guestSlotsByTenant.get(tenantId) ?? 0) + 1);
        guestReservationByDoc.set(documentName, { socketId, tenantId });
      }
    },
    // Fires once per closing connection. This is the usual release path for guest slots.
    onDisconnect: async ({ documentName, socketId }: { documentName: string; socketId: string }) => {
      releaseGuestSlot(documentName, socketId);
    },
    // Fires once per evicted document (page or ephemeral room), mirroring the counting rule.
    afterUnloadDocument: async ({ documentName }: { documentName: string }) => {
      // With the cap disabled nothing was reserved, so skip parsing the name.
      if (limit != null) {
        let tenantId: string | undefined;
        try {
          ({ tenantId } = parseDocName(documentName));
        } catch {
          tenantId = undefined; // never reserved (never matched the pattern onCreateDocument requires)
        }
        if (tenantId !== undefined) {
          const current = openSlotsByTenant.get(tenantId) ?? 0;
          if (current <= 1) openSlotsByTenant.delete(tenantId);
          else openSlotsByTenant.set(tenantId, current - 1);
        }
      }
      // Usually a no-op. Releases the slot when `onLoadDocument` threw and onDisconnect never fired.
      releaseGuestSlot(documentName);
    },
  };
}

// Matches either cap's refusal. Used by index.ts's MCP edit handler.
export function isCapacityRefusal(e: unknown): boolean {
  const reason = (e as { reason?: string } | null | undefined)?.reason;
  return reason === "tenant_open_document_limit" || reason === "tenant_guest_open_document_limit";
}

// Every resident room under the tenant's prefix, ephemeral included (same rule as the cap).
export function countResidentDocs(documentNames: Iterable<string>, tenantId: string): number {
  const prefix = `t:${tenantId}:p:`;
  let count = 0;
  for (const name of documentNames) if (name.startsWith(prefix)) count++;
  return count;
}

export interface CollabConfigDeps {
  rateValkey: IORedis;
  // Replaces the default Redis/Database extensions (e.g. with network-free stand-ins in tests).
  // The cap and the other guards are always appended.
  extensions?: Extension[];
}

export function makeCollabConfig(deps: CollabConfigDeps): ConstructorParameters<typeof Hocuspocus>[0] {
  const base: Extension[] =
    deps.extensions ??
    [
      new PageRedis({ host: hostFromUrl(process.env.VALKEY_URL), port: portFromUrl(process.env.VALKEY_URL) }),

      // Ydoc persistence via Postgres under RLS (withTenant). onAuthenticate has already authorized
      // the principal. Persistence inherits the tenant boundary from documentName.
      new Database({
        fetch: async ({ documentName }) => {
          const { tenantId, pageId, ephemeral } = parseDocName(documentName);
          // Ephemeral rooms are never persisted: the first client seeds them and the result is
          // flushed into the page's Y.Text on close.
          if (ephemeral) return null;
          const state = await loadYdoc(tenantId, pageId);
          if (!state) return state;
          // Compact restore tombstones on cold load. Safe here because the doc is not resident, so
          // no in-memory state can fail to merge with the re-encoded one.
          const compacted = compactIfBloated(state);
          if (compacted) {
            await storeYdoc(tenantId, pageId, compacted);
            return compacted;
          }
          return state;
        },
        store: async ({ documentName, state, instance, context }) => {
          const { tenantId, pageId, ephemeral } = parseDocName(documentName);
          if (ephemeral) return; // ephemeral room is never persisted (flushed to the fence)
          const p = (context as any)?.principal;
          const createdBy =
            p?.kind === "member" ? `user:${p.userId}` : p?.kind === "guest" ? `guest:${p.shareLinkId}` : undefined;
          const result = await storeYdoc(tenantId, pageId, state, createdBy);
          // The store updated no rows (page deleted, or an RLS gap), so edits would be lost on
          // reconnect. Disconnect the clients instead of letting them keep typing.
          if (!result.stored && !result.blocked) {
            const document = instance.documents.get(documentName);
            if (document) {
              for (const conn of document.getConnections()) {
                try {
                  conn.close();
                } catch (err) {
                  console.error(`[ydoc:store] disconnect failed for ${documentName}:`, err);
                }
              }
            }
          }
        },
      }),
    ];
  return {
    port: Number(process.env.COLLAB_PORT ?? 4100),

    // Default is 2000ms. The stored ydoc gates the Publish button, so a shorter debounce keeps it
    // responsive and shrinks the crash-loss window.
    debounce: 800,

    // shutdown.ts owns SIGTERM so it can bound destroy() with a deadline and flush what is left.
    stopOnSignals: false,

    // Appended after `base` so no override can drop them: the open-document cap, guest expiry
    // (closes a guest at the share link's expires_at), periodic re-authorization, and the unload
    // guard. Hook errors are reported because Hocuspocus only logs the message.
    extensions: captureExtensionErrors([
      ...base,
      makeCapExtension(tenantMaxOpenDocs(), tenantGuestMaxOpenDocs()),
      makeGuestExpiryExtension(),
      makeReauthExtension(),
      unloadGuardExtension,
    ]),

    // A refusal is not reported as an error, but a failing check is.
    ...captureHookErrors({ onAuthenticate: makeOnAuthenticate(deps.rateValkey) }),
  };
}

/**
 * The server `index.ts` runs. The unload guard is installed synchronously here as well as by its
 * extension (whose `onConfigure` runs later), and start-up fails without it.
 */
export function createCollabServer(deps: CollabConfigDeps): Hocuspocus {
  const server = new Hocuspocus(makeCollabConfig(deps));
  installUnloadGuard(server);
  assertUnloadGuard(server);
  return server;
}

function hostFromUrl(u?: string) {
  return u ? new URL(u).hostname : "localhost";
}
function portFromUrl(u?: string) {
  return u ? Number(new URL(u).port || 6379) : 6379;
}
