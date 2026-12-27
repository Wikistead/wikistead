// Who receives a room's document and whose edits reach it, over a real socket. Hocuspocus builds the
// connection from `hookPayload.connection.readOnly` and ignores the hook's return value.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as Y from "yjs";
import IORedis from "ioredis";
import postgres from "postgres";
import { Hocuspocus } from "@hocuspocus/server";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { mintGuestToken, mintMemberCollabToken } from "@wikistead/auth";
import { fgaClient, writeTuples, deleteTuples, deleteObjectTuples, type TupleInput } from "@wikistead/authz";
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

const admin = postgres(process.env.DATABASE_ADMIN_URL!);
const writeFresh = async (tuples: TupleInput[]) => {
  for (const t of tuples) await deleteTuples(fgaClient, [t]).catch(() => {});
  await writeTuples(fgaClient, tuples);
};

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
  await admin.end();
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
async function connect(token: string, documentName: string, doc = new Y.Doc()): Promise<Session> {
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

/**
 * An editor writes draft text and stays in the room. The other principal must then be refused without
 * receiving a byte of it.
 */
async function expectRefusedWithoutBytes(token: string): Promise<void> {
  const editor = await connect(await mintMemberCollabToken(cfg, { tenantId: "tenant_dev", sub: "dev-user", groups: [] }), DOC);
  const doc = new Y.Doc();
  try {
    expect(await typeAndReadBack(editor, DOC, "unpublished-draft-text")).toContain("unpublished-draft-text");
    doc.getText("content").insert(0, "from-a-reader");
    const own = Y.encodeStateVector(doc);
    await expect(connect(token, DOC, doc)).rejects.toThrow(/forbidden/);
    expect(doc.getText("content").toString()).toBe("from-a-reader");
    expect(Y.encodeStateVector(doc)).toEqual(own);
    expect(serverText(DOC)).not.toContain("from-a-reader");
  } finally { editor.close(); }
}

describe("a reader gets no draft, and cannot write", () => {
  const LINK = "readonly-view-link";
  const viewTuple = { user: `share_link:${LINK}`, relation: "view_direct", object: `page:${PAGE}` };

  afterAll(async () => { await deleteTuples(fgaClient, [viewTuple]).catch(() => {}); });

  it("refuses view and comment share-link guests", async () => {
    await writeTuples(fgaClient, [viewTuple]);
    for (const capability of ["view", "comment"] as const) {
      await expectRefusedWithoutBytes(await mintGuestToken(cfg, {
        tenantId: "tenant_dev", shareLinkId: LINK, resource: { type: "page", id: PAGE }, capability,
      }));
    }
  });

  it("refuses a view-only member", async () => {
    const VIEWER = "collab-readonly-viewer";
    const tuples = [
      { user: `user:${VIEWER}`, relation: "view_direct", object: `page:${PAGE}` },
      { user: `user:${VIEWER}`, relation: "member", object: "tenant:tenant_dev" },
    ];
    await writeTuples(fgaClient, tuples);
    try {
      const token = await mintMemberCollabToken(cfg, { tenantId: "tenant_dev", sub: VIEWER, groups: [] });
      await expectRefusedWithoutBytes(token);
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

  it("refuses a space view guest", async () => {
    await expectRefusedWithoutBytes(await mint(VIEW_LINK, "view"));
  });

  // The one read-only connection left: an editor while the workspace is scheduled for removal.
  it("gives an editor in a workspace pending removal the document, and discards their edits", async () => {
    const T = "tenant_rofreeze";
    const doc = `t:${T}:p:collab-rofreeze-page`;
    const member = { user: "user:dev-user", relation: "member", object: `tenant:${T}` };
    await admin`INSERT INTO tenants (id, slug, plan) VALUES (${T}, 'rofreeze', 'business') ON CONFLICT (id) DO UPDATE SET deleted_at = NULL`;
    await writeFresh([member]);
    const before = await connect("dev-token", doc);
    try {
      expect(await typeAndReadBack(before, doc, "draft-before-removal")).toContain("draft-before-removal");
      await admin`UPDATE tenants SET deleted_at = now() WHERE id = ${T}`;
      const s = await connect("dev-token", doc);
      try {
        expect(s.doc.getText("content").toString()).toContain("draft-before-removal");
        expect(await typeAndReadBack(s, doc, "written-during-removal")).not.toContain("written-during-removal");
      } finally { s.close(); }
    } finally {
      before.close();
      await deleteTuples(fgaClient, [member]).catch(() => {});
      await admin`DELETE FROM tenants WHERE id = ${T}`.catch(() => {});
    }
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
