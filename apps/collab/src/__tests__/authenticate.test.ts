// Tokens only assert identity. OpenFGA re-derives authority for every document.
import { describe, it, expect, afterAll } from "vitest";
import { mintMemberCollabToken, mintGuestToken } from "@wikistead/auth";
import type { Capability } from "@wikistead/types";
import { fgaClient, writeTuples, deleteTuples, deleteObjectTuples } from "@wikistead/authz";
import { beforeAll } from "vitest";
import { authenticate, parseDocName } from "../authenticate.js";

const cfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 };
// A page and space owned by this suite, so residue on shared dev fixtures cannot break it.
const PAGE = "collab-authz";
const SUITE_SPACE = "collab-authz-space";
const DOC = `t:tenant_dev:p:${PAGE}`;
const SUITE_TUPLES = [
  { user: "tenant:tenant_dev", relation: "tenant", object: `space:${SUITE_SPACE}` },
  { user: "user:dev-user", relation: "manager", object: `space:${SUITE_SPACE}` }, // manager => writable member
  { user: `space:${SUITE_SPACE}`, relation: "space", object: `page:${PAGE}` },
  { user: "user:*", relation: "published", object: `page:${PAGE}` },
  { user: "share_link:*", relation: "published", object: `page:${PAGE}` },
];
beforeAll(async () => {
  for (const t of SUITE_TUPLES) await deleteTuples(fgaClient, [t]).catch(() => {}); // idempotent re-run
  await writeTuples(fgaClient, SUITE_TUPLES);
});
afterAll(async () => {
  await deleteObjectTuples(fgaClient, `page:${PAGE}`).catch(() => {});
  await deleteObjectTuples(fgaClient, `space:${SUITE_SPACE}`).catch(() => {});
});

describe("authenticating a member collab token", () => {
  it("admits a member with access, taking authority from OpenFGA", async () => {
    const token = await mintMemberCollabToken(cfg, { tenantId: "tenant_dev", sub: "dev-user", groups: [] });
    const r = await authenticate({ token, documentName: DOC });
    expect(r.principal).toMatchObject({ kind: "member", tenantId: "tenant_dev", userId: "dev-user" });
    expect(r.readOnly).toBe(false);
  });

  it("rejects a token whose tenant ≠ the document's tenant (cross-tenant)", async () => {
    const token = await mintMemberCollabToken(cfg, { tenantId: "tenant_acme", sub: "dev-user", groups: [] });
    await expect(authenticate({ token, documentName: DOC })).rejects.toThrow(/tenant mismatch/);
  });

  it("rejects a validly signed token for a subject with no FGA access", async () => {
    const token = await mintMemberCollabToken(cfg, { tenantId: "tenant_dev", sub: "collab-stranger", groups: [] });
    await expect(authenticate({ token, documentName: DOC })).rejects.toThrow(/no access/);
  });

  it("dev-token bypass still works (dev only)", async () => {
    const r = await authenticate({ token: "dev-token", documentName: DOC });
    expect(r.principal).toMatchObject({ kind: "member", userId: "dev-user" });
  });

  // A view-only member is admitted read-only, so the server rejects writes whatever the client does.
  it("admits a view-only member as read-only", async () => {
    const VIEWER = "collab-viewonly";
    await writeTuples(fgaClient, [
      { user: `user:${VIEWER}`, relation: "view_direct", object: `page:${PAGE}` },
      { user: `user:${VIEWER}`, relation: "member", object: "tenant:tenant_dev" },
    ]);
    try {
      const token = await mintMemberCollabToken(cfg, { tenantId: "tenant_dev", sub: VIEWER, groups: [] });
      const r = await authenticate({ token, documentName: DOC });
      expect(r.principal).toMatchObject({ kind: "member", userId: VIEWER });
      expect(r.readOnly).toBe(true);
    } finally {
      await deleteTuples(fgaClient, [
        { user: `user:${VIEWER}`, relation: "view_direct", object: `page:${PAGE}` },
        { user: `user:${VIEWER}`, relation: "member", object: "tenant:tenant_dev" },
      ]).catch(() => {});
    }
  });
});

// Revoking deletes the share_link tuple. Authority is re-checked on every connect, so a disconnected
// guest cannot rejoin with the same, still structurally valid, token.
describe("blocking a guest's reconnect after revoke", () => {
  const guestCfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 };
  const LINK = "collab-revoke-link";
  const tuple = { user: `share_link:${LINK}`, relation: "view_direct", object: `page:${PAGE}` }; // view is computed → grant view_base

  it("admits a guest while the tuple exists and rejects the same token after deletion", async () => {
    await writeTuples(fgaClient, [tuple]);
    const token = await mintGuestToken(guestCfg, {
      tenantId: "tenant_dev", shareLinkId: LINK, resource: { type: "page", id: PAGE }, capability: "view",
    });
    try {
      const ok = await authenticate({ token, documentName: DOC });
      expect(ok.principal).toMatchObject({ kind: "guest", shareLinkId: LINK });
      expect(ok.readOnly).toBe(true);

      await deleteTuples(fgaClient, [tuple]);
      await expect(authenticate({ token, documentName: DOC })).rejects.toThrow(/denied|expired|forbidden/);
    } finally {
      await deleteTuples(fgaClient, [tuple]).catch(() => {});
    }
  });
});

// Edit guests write. View and comment guests are read-only, and a token claiming edit without edit
// authority is denied.
describe("deriving readOnly from the guest capability", () => {
  const guestCfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 };
  const LINK = "cap-link-collab";
  const editTuple = { user: `share_link:${LINK}`, relation: "edit_direct", object: `page:${PAGE}` };
  const viewTuple = { user: `share_link:${LINK}`, relation: "view_direct", object: `page:${PAGE}` };
  const mint = (capability: Capability) => mintGuestToken(guestCfg, {
    tenantId: "tenant_dev", shareLinkId: LINK, resource: { type: "page", id: PAGE }, capability,
  });
  afterAll(async () => { for (const t of [editTuple, viewTuple]) await deleteTuples(fgaClient, [t]).catch(() => {}); });

  it("admits an edit guest as writable", async () => {
    await writeTuples(fgaClient, [editTuple]);
    const r = await authenticate({ token: await mint("edit"), documentName: DOC });
    expect(r.principal).toMatchObject({ kind: "guest", capability: "edit" });
    expect(r.readOnly).toBe(false);
    await deleteTuples(fgaClient, [editTuple]).catch(() => {});
  });

  it("admits a comment guest as read-only", async () => {
    // Comments go over HTTP. Collab only distinguishes edit from non-edit, so it checks 'view'.
    await writeTuples(fgaClient, [{ user: `share_link:${LINK}`, relation: "view_direct", object: `page:${PAGE}` }]);
    const r = await authenticate({ token: await mint("comment"), documentName: DOC });
    expect(r.readOnly).toBe(true);
    await deleteTuples(fgaClient, [{ user: `share_link:${LINK}`, relation: "view_direct", object: `page:${PAGE}` }]).catch(() => {});
  });

  it("denies a token claiming edit when the link has only view authority", async () => {
    await writeTuples(fgaClient, [viewTuple]);
    await expect(authenticate({ token: await mint("edit"), documentName: DOC })).rejects.toThrow(/denied|expired|forbidden|access/);
    // The same link with a view token is admitted read-only.
    const r = await authenticate({ token: await mint("view"), documentName: DOC });
    expect(r.readOnly).toBe(true);
    await deleteTuples(fgaClient, [viewTuple]).catch(() => {});
  });
});

// A space share-link token admits the guest to any published page in the space, never to a page
// outside it or after revoke.
describe("authenticating a space share-link token", () => {
  const guestCfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 };
  const SPACE = "sl-space-view";
  const LINK = "sl-link-view";
  const spaceGrant = { user: `share_link:${LINK}`, relation: "viewer", object: `space:${SPACE}` };
  const pageInSpace = { user: `space:${SPACE}`, relation: "space", object: `page:${PAGE}` };

  it("admits a space view guest to pages in the space and rejects others and after revoke", async () => {
    // Delete one at a time: a batch delete aborts if any tuple is already gone.
    for (const t of [spaceGrant, pageInSpace]) await deleteTuples(fgaClient, [t]).catch(() => {});
    await writeTuples(fgaClient, [spaceGrant, pageInSpace]);
    const token = await mintGuestToken(guestCfg, {
      tenantId: "tenant_dev", shareLinkId: LINK, resource: { type: "space", id: SPACE }, capability: "view",
    });
    try {
      const r = await authenticate({ token, documentName: DOC });
      expect(r.principal).toMatchObject({ kind: "guest", shareLinkId: LINK });
      expect(r.readOnly).toBe(true);

      // A page outside the space is rejected.
      await expect(authenticate({ token, documentName: "t:tenant_dev:p:not-in-space-xyz" }))
        .rejects.toThrow(/denied|expired|forbidden/);

      // Revoke by deleting the space tuple, after which the same token is rejected.
      await deleteTuples(fgaClient, [spaceGrant]);
      await expect(authenticate({ token, documentName: DOC })).rejects.toThrow(/denied|expired|forbidden/);
    } finally {
      // One at a time: spaceGrant is already gone.
      for (const t of [spaceGrant, pageInSpace]) await deleteTuples(fgaClient, [t]).catch(() => {});
    }
  });
});

// A space token's capability is honoured as for a page link. OpenFGA (editor from space) is the
// authority, so claiming `edit` on a view-only link is refused outright.
describe("authenticating a space edit share-link token", () => {
  const guestCfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 };
  const SPACE = "sl-space-edit";
  const EDIT_LINK = "sl-editlink";
  const VIEW_LINK = "sl-viewlink";
  const editGrant = { user: `share_link:${EDIT_LINK}`, relation: "editor", object: `space:${SPACE}` };
  const viewGrant = { user: `share_link:${VIEW_LINK}`, relation: "viewer", object: `space:${SPACE}` };
  const pageInSpace = { user: `space:${SPACE}`, relation: "space", object: `page:${PAGE}` };
  const all = [editGrant, viewGrant, pageInSpace];
  const mint = (shareLinkId: string, capability: Capability) => mintGuestToken(guestCfg, {
    tenantId: "tenant_dev", shareLinkId, resource: { type: "space", id: SPACE }, capability,
  });

  beforeAll(async () => {
    for (const t of all) await deleteTuples(fgaClient, [t]).catch(() => {});
    await writeTuples(fgaClient, all);
  });
  afterAll(async () => { for (const t of all) await deleteTuples(fgaClient, [t]).catch(() => {}); });

  it("admits a space edit guest as writable", async () => {
    const r = await authenticate({ token: await mint(EDIT_LINK, "edit"), documentName: DOC });
    expect(r.principal).toMatchObject({ kind: "guest", shareLinkId: EDIT_LINK, capability: "edit" });
    expect(r.readOnly).toBe(false);
  });

  it("lets a space edit guest into the ephemeral Excalidraw room", async () => {
    const r = await authenticate({ token: await mint(EDIT_LINK, "edit"), documentName: `${DOC}:x:anchor-space-edit` });
    expect(r.readOnly).toBe(false);
  });

  it("refuses a space token claiming edit on a view-only link", async () => {
    await expect(authenticate({ token: await mint(VIEW_LINK, "edit"), documentName: DOC }))
      .rejects.toThrow(/denied|expired|forbidden/);
  });

  it("refuses a space view guest the ephemeral room", async () => {
    await expect(authenticate({ token: await mint(VIEW_LINK, "view"), documentName: `${DOC}:x:anchor-space-edit` }))
      .rejects.toThrow(/denied|expired|forbidden|edit/);
  });

  it("refuses a space edit guest a page outside the space", async () => {
    await expect(authenticate({ token: await mint(EDIT_LINK, "edit"), documentName: "t:tenant_dev:p:not-in-space-edit" }))
      .rejects.toThrow(/denied|expired|forbidden/);
  });

  it("refuses the same edit token after revoke", async () => {
    await deleteTuples(fgaClient, [editGrant]);
    try {
      await expect(authenticate({ token: await mint(EDIT_LINK, "edit"), documentName: DOC }))
        .rejects.toThrow(/denied|expired|forbidden/);
    } finally {
      await writeTuples(fgaClient, [editGrant]).catch(() => {});
    }
  });
});

// The ephemeral Excalidraw room (t:<tenant>:p:<pageId>:x:<anchor>) requires edit on the page and
// enforces tenant isolation like the page room.
describe("authenticating into an ephemeral Excalidraw room", () => {
  const EX = `t:tenant_dev:p:${PAGE}:x:anchor-1`;
  const VO = "collab-exview";
  const voTuple = { user: `user:${VO}`, relation: "view_direct", object: `page:${PAGE}` };

  it("admits a member with edit access", async () => {
    const token = await mintMemberCollabToken(cfg, { tenantId: "tenant_dev", sub: "dev-user", groups: [] });
    const r = await authenticate({ token, documentName: EX });
    expect(r.readOnly).toBe(false);
  });

  it("denies a view-only member", async () => {
    await writeTuples(fgaClient, [voTuple]);
    try {
      const token = await mintMemberCollabToken(cfg, { tenantId: "tenant_dev", sub: VO, groups: [] });
      await expect(authenticate({ token, documentName: EX })).rejects.toThrow(/edit/);
    } finally {
      await deleteTuples(fgaClient, [voTuple]).catch(() => {});
    }
  });

  it("rejects a cross-tenant token", async () => {
    const token = await mintMemberCollabToken(cfg, { tenantId: "tenant_acme", sub: "dev-user", groups: [] });
    await expect(authenticate({ token, documentName: EX })).rejects.toThrow(/tenant mismatch/);
  });
});

// `ephemeral` drives both the edit requirement and skipping persistence. Colon-free UUIDs make `:x:`
// unambiguous, and the ephemeral pattern is matched before the page pattern's greedy tail.
describe("parseDocName (ephemeral discriminant)", () => {
  it("parses a normal page room (ephemeral=false)", () => {
    expect(parseDocName("t:tenant_dev:p:demo")).toEqual({ tenantId: "tenant_dev", pageId: "demo", ephemeral: false });
  });
  it("parses an ephemeral room to the same page (ephemeral=true)", () => {
    expect(parseDocName("t:tenant_dev:p:demo:x:anchor-1")).toEqual({ tenantId: "tenant_dev", pageId: "demo", ephemeral: true });
  });
  it("distinguishes page rooms from ephemeral rooms", () => {
    expect(parseDocName("t:acme:p:11111111-2222-3333").ephemeral).toBe(false);
    const e = parseDocName("t:acme:p:11111111-2222-3333:x:z9");
    expect(e).toEqual({ tenantId: "acme", pageId: "11111111-2222-3333", ephemeral: true });
  });
  it("throws on a malformed name", () => {
    expect(() => parseDocName("not-a-doc")).toThrow(/bad document name/);
    expect(() => parseDocName("t:x:q:y")).toThrow(/bad document name/);
  });
});
