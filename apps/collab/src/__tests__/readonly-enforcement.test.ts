// Hocuspocus builds the connection from `hookPayload.connection.readOnly` and ignores the hook's return
// value, so this checks what actually reaches the server document.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as Y from "yjs";
import IORedis from "ioredis";
import { Hocuspocus } from "@hocuspocus/server";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { mintGuestToken, mintMemberCollabToken } from "@wikistead/auth";
import { fgaClient, writeTuples, deleteTuples, deleteObjectTuples } from "@wikistead/authz";
import { makeOnAuthenticate } from "../on-authenticate.js";

const cfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 };

// A page and space owned by this suite, so residue on shared dev fixtures cannot break it.
const PAGE = "collab-readonly";
const SPACE = "collab-readonly-space";
const DOC = `t:tenant_dev:p:${PAGE}`;
const EPHEMERAL_DOC = `${DOC}:x:anchor-readonly`;

const SUITE_TUPLES = [
  { user: "tenant:tenant_dev", relation: "tenant", object: `space:${SPACE}` },
  { user: "user:dev-user", relation: "manager", object: `space:${SPACE}` },
  { user: `space:${SPACE}`, relation: "space", object: `page:${PAGE}` },
  // Space inheritance only reaches a published page.
  { user: "user:*", relation: "published", object: `page:${PAGE}` },
  { user: "share_link:*", relation: "published", object: `page:${PAGE}` },
];

// With default (unlimited) caps `bumpRateBucket` makes no Valkey call, so this lazy client never
// connects. If the limiter started doing I/O by default, the suite would fail instead of using a shared Valkey.
const rateValkey = new IORedis(process.env.VALKEY_URL ?? "redis://localhost:6379", { lazyConnect: true });

let server: Hocuspocus;
let port: number;

beforeAll(async () => {
  for (const t of SUITE_TUPLES) await deleteTuples(fgaClient, [t]).catch(() => {}); // idempotent re-run
  await writeTuples(fgaClient, SUITE_TUPLES);

  server = new Hocuspocus({
    quiet: true,
    stopOnSignals: false, // a test server must not install process-wide signal handlers
    // The same hook index.ts installs.
    onAuthenticate: makeOnAuthenticate(rateValkey),
  });
  // Port 0 lets the OS pick a free port, so parallel runs do not collide.
  await server.listen(0);
  port = (server.server!.httpServer.address() as { port: number }).port;
});

afterAll(async () => {
  await server?.destroy().catch(() => {});
  await deleteObjectTuples(fgaClient, `page:${PAGE}`).catch(() => {});
  await deleteObjectTuples(fgaClient, `space:${SPACE}`).catch(() => {});
  rateValkey.disconnect();
});

/** The server's copy of the room, which is what persistence would store. */
function serverText(documentName: string): string {
  return server.documents.get(documentName)?.getText("content").toString() ?? "";
}

async function until(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return predicate();
}

interface Session { doc: Y.Doc; provider: HocuspocusProvider; close: () => void }

/** Connect a real client and wait for the initial sync (or an authentication refusal). */
async function connect(token: string, documentName: string): Promise<Session> {
  const doc = new Y.Doc();
  const provider = new HocuspocusProvider({
    url: `ws://127.0.0.1:${port}`,
    name: documentName,
    token,
    document: doc,
    // No periodic resync, so whether a write arrives does not depend on how long we wait.
    forceSyncInterval: false,
    preserveConnection: false,
  });
  let refused = false;
  provider.on("authenticationFailed", () => { refused = true; });
  const ok = await until(() => provider.isSynced || refused, 8000);
  if (!ok) throw new Error(`client never synced to ${documentName}`);
  if (refused) throw new Error("forbidden: authentication failed");
  return { doc, provider, close: () => { provider.destroy(); } };
}

/**
 * Types into the client document and returns the server document's text. The wait is much longer
  * than the writable path needs, so an absent write is a real refusal and no timing artefact.
 */
async function typeAndReadBack(s: Session, documentName: string, text: string): Promise<string> {
  s.doc.getText("content").insert(0, text);
  await until(() => serverText(documentName).includes(text), 3000);
  return serverText(documentName);
}

describe("a read-only principal's writes never reach the server document", () => {
  const LINK = "readonly-view-link";
  const viewTuple = { user: `share_link:${LINK}`, relation: "view_direct", object: `page:${PAGE}` };

  afterAll(async () => { await deleteTuples(fgaClient, [viewTuple]).catch(() => {}); });

  it("admits a view share-link guest but discards their edits", async () => {
    await writeTuples(fgaClient, [viewTuple]);
    const token = await mintGuestToken(cfg, {
      tenantId: "tenant_dev", shareLinkId: LINK, resource: { type: "page", id: PAGE }, capability: "view",
    });
    const s = await connect(token, DOC);
    try {
      expect(await typeAndReadBack(s, DOC, "guest-view-must-not-persist")).toBe("");
    } finally { s.close(); }
  });

  it("admits a view-only member but discards their edits", async () => {
    const VIEWER = "collab-readonly-viewer";
    const tuples = [
      { user: `user:${VIEWER}`, relation: "view_direct", object: `page:${PAGE}` },
      { user: `user:${VIEWER}`, relation: "member", object: "tenant:tenant_dev" },
    ];
    await writeTuples(fgaClient, tuples);
    try {
      const token = await mintMemberCollabToken(cfg, { tenantId: "tenant_dev", sub: VIEWER, groups: [] });
      const s = await connect(token, DOC);
      try {
        expect(await typeAndReadBack(s, DOC, "member-view-must-not-persist")).toBe("");
      } finally { s.close(); }
    } finally {
      await deleteTuples(fgaClient, tuples).catch(() => {});
    }
  });

  it("accepts edits from a member with edit access", async () => {
    const token = await mintMemberCollabToken(cfg, { tenantId: "tenant_dev", sub: "dev-user", groups: [] });
    const s = await connect(token, DOC);
    try {
      expect(await typeAndReadBack(s, DOC, "editor-writes")).toContain("editor-writes");
    } finally { s.close(); }
  });
});

describe("space share-link guests can edit only with an edit link", () => {
  const EDIT_LINK = "ro-space-edit-link";
  const VIEW_LINK = "ro-space-view-link";
  const editTuple = { user: `share_link:${EDIT_LINK}`, relation: "editor", object: `space:${SPACE}` };
  const viewTuple = { user: `share_link:${VIEW_LINK}`, relation: "viewer", object: `space:${SPACE}` };

  beforeAll(async () => {
    for (const t of [editTuple, viewTuple]) await deleteTuples(fgaClient, [t]).catch(() => {});
    await writeTuples(fgaClient, [editTuple, viewTuple]);
  });
  afterAll(async () => {
    for (const t of [editTuple, viewTuple]) await deleteTuples(fgaClient, [t]).catch(() => {});
  });

  const mint = (shareLinkId: string, capability: "view" | "edit") =>
    mintGuestToken(cfg, { tenantId: "tenant_dev", shareLinkId, resource: { type: "space", id: SPACE }, capability });

  it("accepts edits from a space edit guest", async () => {
    const s = await connect(await mint(EDIT_LINK, "edit"), DOC);
    try {
      expect(await typeAndReadBack(s, DOC, "space-edit-guest-writes")).toContain("space-edit-guest-writes");
    } finally { s.close(); }
  });

  it("admits a space view guest read-only", async () => {
    const s = await connect(await mint(VIEW_LINK, "view"), DOC);
    // Capture after joining: without a Database extension the room unloads when its last connection drops.
    const before = serverText(DOC);
    try {
      expect(await typeAndReadBack(s, DOC, "space-view-guest-must-not-persist")).toBe(before);
    } finally { s.close(); }
  });

  // The ephemeral Excalidraw room requires `edit`, so a view guest is refused outright.
  it("lets a space edit guest into the ephemeral room and refuses a view guest", async () => {
    const s = await connect(await mint(EDIT_LINK, "edit"), EPHEMERAL_DOC);
    try {
      expect(await typeAndReadBack(s, EPHEMERAL_DOC, "space-edit-guest-draws")).toContain("space-edit-guest-draws");
    } finally { s.close(); }
    await expect(connect(await mint(VIEW_LINK, "view"), EPHEMERAL_DOC)).rejects.toThrow(/forbidden/);
  });
});
