// Realtime collaboration server (Yjs + Hocuspocus). onAuthenticate accepts both member (OIDC) and
// guest (share link) tokens and checks the capability for the requested document before anyone
// joins a room. Rooms are namespaced by tenant. The Hocuspocus configuration is in collab-config.ts.
// This file starts the server and runs the Valkey pub/sub subscribers that need the server instance.
import * as Y from "yjs";
import IORedis from "ioredis";
import { docName } from "@wikistead/types";
import { fgaClient, check, resolveFgaReadOnly } from "@wikistead/authz";
import { assertRuntimeRoleRestricted } from "@wikistead/auth";
import { pool } from "./db.js";
import { createCollabServer, isCapacityRefusal, countResidentDocs } from "./collab-config.js";
import { parseDocName } from "./authenticate.js";
import { storeYdoc } from "./ydoc.js";
import { closeRevokedGuestConnections } from "./revoke.js";
import { makeShutdown, installShutdownSignals } from "./shutdown.js";
import { bootErrorTracking, captureError } from "@wikistead/hooks";
import { planBodyEdit, EditApplyError, parseMcpEditRequest } from "./mcp-edit-apply.js";

// Opt-in error reporting (SENTRY_DSN). Runs before anything that can fail at boot.
await bootErrorTracking("collab");

// A normal-mode Valkey client for the connect rate buckets (the pub/sub clients below are in
// subscriber mode and cannot run INCR).
const rateValkey = new IORedis(process.env.VALKEY_URL ?? "redis://localhost:6379");

// Refuse to start unless the runtime database role is subject to row-level security.
await assertRuntimeRoleRestricted(pool as never, "collab");

// Look up the OpenFGA store and model by name, read-only. Fails at boot if there is none or more
// than one. Explicit OPENFGA_STORE_ID / OPENFGA_MODEL_ID take precedence.
await resolveFgaReadOnly(process.env, { who: "collab" });

const server = createCollabServer({ rateValkey });

server.listen();

// A rolling update sends SIGTERM; see shutdown.ts.
installShutdownSignals(makeShutdown({ server }));

// ── Restore ───────────────────────────────────────────────────────────────
//
// The API server has already written pages.ydoc. This signal only pushes the restored state to
// connected clients right away. If it is missed, clients get it on their next reconnect.
const restoreSub = new IORedis(process.env.VALKEY_URL ?? "redis://localhost:6379");

restoreSub.psubscribe("wks:restore:*", (err) => {
  if (err) console.error("[restore:sub] subscribe failed:", err);
});

restoreSub.on("pmessage", (_pattern: string, channel: string, data: string) => {
  const documentName = channel.replace("wks:restore:", "");
  const document = server.documents.get(documentName);
  if (!document) return;  // not open, so the next open loads the already updated pages.ydoc

  try {
    const update = Buffer.from(data, "base64");
    Y.applyUpdate(document, update);
    // Triggers the debounced store, which creates a revision so the restore can be undone.
    // The Redis extension propagates the update to other pods.
  } catch (err) {
    console.error(`[restore:apply] failed for ${documentName}:`, err);
    captureError(err, { worker: "restore" });
  }
});

// ── Publish flush ─────────────────────────────────────────────────────────
//
// Publishing reads pages.ydoc, which lags the live doc by the store debounce. Before publishing,
// the API asks this pod to store the live doc now and waits for the ack. Request and ack use
// different prefixes so the request pattern never matches an ack.
const flushSub = new IORedis(process.env.VALKEY_URL ?? "redis://localhost:6379");
const flushPub = new IORedis(process.env.VALKEY_URL ?? "redis://localhost:6379");

flushSub.psubscribe("wks:flushreq:*", (err) => {
  if (err) console.error("[flush:sub] subscribe failed:", err);
});

flushSub.on("pmessage", async (_pattern: string, channel: string, reqId: string) => {
  const documentName = channel.replace("wks:flushreq:", "");
  try {
    const document = server.documents.get(documentName);
    if (document) {
      const { tenantId, pageId } = parseDocName(documentName);
      // Bypass the debounce.
      await storeYdoc(tenantId, pageId, Y.encodeStateAsUpdate(document));
    }
  } catch (err) {
    console.error(`[flush:apply] failed for ${documentName}:`, err);
    captureError(err, { worker: "flush" });
  } finally {
    // Always ack: on error or a doc not open here, pages.ydoc is the best snapshot available.
    flushPub.publish(`wks:flushack:${reqId}`, "1").catch(() => {});
  }
});

// ── MCP edit_body ─────────────────────────────────────────────────────────
//
// The API never touches Yjs. It publishes wks:mcpedit:<docName> with the edit and the resolved
// principal, and this pod applies it as a Y.Text operation on the live doc so it merges with
// concurrent editors. A per-doc Valkey lock (SET NX PX) elects one pod to apply it. The pod
// re-checks `edit` in OpenFGA and the tenant as defense in depth. With several pods, the winner
// may load the last stored state if another pod holds the doc (Redis sync is eventual).
//
// Lock TTL. Must be shorter than the API's ack timeout (collab-mcpedit.ts), so an API timeout means
// the applier did not finish and a client retry cannot apply twice.
const MCP_EDIT_LOCK_TTL_MS = 8000;
const mcpEditSub = new IORedis(process.env.VALKEY_URL ?? "redis://localhost:6379");
const mcpEditLock = new IORedis(process.env.VALKEY_URL ?? "redis://localhost:6379");
const mcpEditPub = new IORedis(process.env.VALKEY_URL ?? "redis://localhost:6379");

mcpEditSub.psubscribe("wks:mcpedit:*", (err) => {
  if (err) console.error("[mcpedit:sub] subscribe failed:", err);
});

mcpEditSub.on("pmessage", async (_pattern: string, channel: string, data: string) => {
  const documentName = channel.replace("wks:mcpedit:", "");
  let reqId = "";
  let acked = false;
  // On success the ack carries `before`/`after` for the assistant panel's diff preview and undo.
  // The external MCP edit_body handler ignores them.
  const ack = (ok: boolean, error?: string, snapshot?: { before: string; after: string }) => {
    if (acked) return;
    acked = true;
    mcpEditPub.publish(`wks:mcpeditack:${reqId}`, JSON.stringify({ ok, error, ...snapshot })).catch(() => {});
  };
  const lockKey = `wks:mcpeditlock:${documentName}`;
  let holdLock = false;
  try {
    const request = parseMcpEditRequest(data); // throws EditApplyError on malformed input
    reqId = request.reqId;
    // The TTL frees the lock if the applier crashes. A pod that loses the election stays silent.
    const got = await mcpEditLock.set(lockKey, reqId, "PX", MCP_EDIT_LOCK_TTL_MS, "NX");
    if (got !== "OK") return; // another pod owns this request
    holdLock = true;

    const { tenantId, pageId } = parseDocName(documentName);
    if (request.tenant !== tenantId) return ack(false, "forbidden"); // tenant-bound: the message must match the room
    const allowed = await check(fgaClient, request.user, "edit", { type: "page", id: pageId });
    if (!allowed) return ack(false, "forbidden");

    // One Y.Text transaction on the doc (reused if resident, otherwise loaded). Loading runs
    // onCreateDocument, so a tenant at its open-document cap is refused here.
    const connection = await server.openDirectConnection(documentName);
    let snapshot: { before: string; after: string } | undefined;
    try {
      let applyError: string | undefined;
      await connection.transact((document) => {
        const ytext = document.getText("content");
        const before = ytext.toString();
        let plan;
        try {
          plan = planBodyEdit(before, request.op);
        } catch (e) {
          applyError = e instanceof EditApplyError ? e.message : "edit failed";
          return; // leave the doc untouched
        }
        if (plan.deleteCount > 0) ytext.delete(plan.from, plan.deleteCount);
        if (plan.insert) ytext.insert(plan.from, plan.insert);
        snapshot = { before, after: ytext.toString() };
      });
      if (applyError) return ack(false, applyError);
    } finally {
      await connection.disconnect().catch(() => {});
    }
    ack(true, undefined, snapshot);
  } catch (e) {
    // A dedicated error so the API can report a retryable "too many pages open".
    if (isCapacityRefusal(e)) return ack(false, "capacity");
    ack(false, e instanceof EditApplyError ? e.message : "edit failed");
  } finally {
    if (holdLock) await mcpEditLock.del(lockKey).catch(() => {});
  }
});

// ── Share-link revoke ─────────────────────────────────────────────────────
//
// Hocuspocus never re-authenticates an open connection, so after the API deletes the share link's
// tuple it publishes wks:revoke:t:<tenantId> and this pod closes that link's guests in every room
// of the tenant (a folder or space link reaches many pages). Unsynced guest edits are dropped on
// purpose. Other connections are untouched. If the signal is missed, the reconnect check and the
// periodic re-authorization pass (reauth.ts) still close the guest out.
const revokeSub = new IORedis(process.env.VALKEY_URL ?? "redis://localhost:6379");

revokeSub.psubscribe("wks:revoke:*", (err) => {
  if (err) console.error("[revoke:sub] subscribe failed:", err);
});

revokeSub.on("pmessage", (_pattern: string, channel: string, data: string) => {
  closeRevokedGuestConnections(server.documents, channel, data);
});

// ── Title-dictionary invalidation ─────────────────────────────────────────
//
// After a reindex (rename, privatise, delete, publish) the API publishes wks:dict:<tenantId>, and
// every client in the tenant is told to refetch its title dictionary so stale links disappear.
// The ping carries no pageId: it reaches guests on unrelated links, and an id would reveal that
// the page exists. A missed ping only delays the refresh.
const dictSub = new IORedis(process.env.VALKEY_URL ?? "redis://localhost:6379");

dictSub.psubscribe("wks:dict:*", (err) => {
  if (err) console.error("[dict:sub] subscribe failed:", err);
});

dictSub.on("pmessage", (_pattern: string, channel: string, _data: string) => {
  const tenantId = channel.replace("wks:dict:", "");
  const roomPrefix = `t:${tenantId}:p:`;
  server.documents.forEach((document, name) => {
    if (!name.startsWith(roomPrefix)) return;
    try {
      document.broadcastStateless(JSON.stringify({ type: "dict-invalidate" }));
    } catch (err) {
      console.error(`[dict:broadcast] failed for ${name}:`, err);
    }
  });
});

// ── Open-document count ───────────────────────────────────────────────────
//
// Answers GET /billing/usage with the documents loaded on this pod. This can briefly undercount
// the cap's reservation counter during a load burst, which also counts documents still loading.
// The admin check happens in the API server. This channel trusts Valkey like the others.
const collabDocCountSub = new IORedis(process.env.VALKEY_URL ?? "redis://localhost:6379");
const collabDocCountPub = new IORedis(process.env.VALKEY_URL ?? "redis://localhost:6379");

collabDocCountSub.psubscribe("wks:doccount-req:*", (err) => {
  if (err) console.error("[doccount:sub] subscribe failed:", err);
});

collabDocCountSub.on("pmessage", (_pattern: string, channel: string, data: string) => {
  // A malformed message must not crash the pod.
  try {
    const { tenantId } = JSON.parse(data) as { tenantId: string };
    const reqId = channel.replace("wks:doccount-req:", "");
    const count = countResidentDocs(server.documents.keys(), tenantId);
    collabDocCountPub.publish(`wks:doccount-ack:${reqId}`, JSON.stringify({ count }));
  } catch (e) {
    console.error("[doccount:apply] malformed request message:", e);
  }
});

// ---- helpers ----

export { docName };
