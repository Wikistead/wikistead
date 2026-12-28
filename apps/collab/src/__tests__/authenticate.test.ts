// Tokens only assert identity. OpenFGA re-derives authority for every document.
import { describe, it, expect, afterAll } from "vitest";
import { mintMemberCollabToken, mintGuestToken } from "@wikistead/auth";
import type { Capability } from "@wikistead/types";
import { check, fgaClient, writeTuples, deleteTuples, deleteObjectTuples } from "@wikistead/authz";
import { beforeAll } from "vitest";
import { authenticate, parseDocName } from "../authenticate.js";

const cfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 };
// A page and space owned by this suite, so residue on shared dev fixtures cannot break it.
const PAGE = "collab-authz";
const SUITE_SPACE = "collab-authz-space";
const DOC = `t:tenant_dev:p:${PAGE}`;
const DENIED = { reason: "access_denied" };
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
    await expect(authenticate({ token, documentName: DOC })).rejects.toMatchObject(DENIED);
  });

  it("dev-token bypass still works (dev only)", async () => {
    const r = await authenticate({ token: "dev-token", documentName: DOC });
    expect(r.principal).toMatchObject({ kind: "member", userId: "dev-user" });
  });

  // The room holds the unpublished draft, which a viewer may not read over HTTP either.
  it("refuses a view-only member", async () => {
    const VIEWER = "collab-viewonly";
    await writeTuples(fgaClient, [
      { user: `user:${VIEWER}`, relation: "view_direct", object: `page:${PAGE}` },
      { user: `user:${VIEWER}`, relation: "member", object: "tenant:tenant_dev" },
    ]);
    try {
      const token = await mintMemberCollabToken(cfg, { tenantId: "tenant_dev", sub: VIEWER, groups: [] });
      await expect(authenticate({ token, documentName: DOC })).rejects.toMatchObject(DENIED);
      // The same person with edit is admitted, so the refusal is about the right and nothing else.
      const edit = { user: `user:${VIEWER}`, relation: "edit_direct", object: `page:${PAGE}` };
      await writeTuples(fgaClient, [edit]);
      try {
        expect((await authenticate({ token, documentName: DOC })).readOnly).toBe(false);
      } finally {
        await deleteTuples(fgaClient, [edit]).catch(() => {});
      }
    } finally {
      await deleteTuples(fgaClient, [
        { user: `user:${VIEWER}`, relation: "view_direct", object: `page:${PAGE}` },
        { user: `user:${VIEWER}`, relation: "member", object: "tenant:tenant_dev" },
      ]).catch(() => {});
    }
  });

  it("refuses a member who can only read because the page is public", async () => {
    const READER = "collab-public-reader";
    const tuples = [
      { user: "user:*", relation: "view_base", object: `page:${PAGE}` },
      { user: `user:${READER}`, relation: "member", object: "tenant:tenant_dev" },
    ];
    await writeTuples(fgaClient, tuples);
    try {
      expect(await check(fgaClient, `user:${READER}`, "view", { type: "page", id: PAGE })).toBe(true);
      const token = await mintMemberCollabToken(cfg, { tenantId: "tenant_dev", sub: READER, groups: [] });
      await expect(authenticate({ token, documentName: DOC })).rejects.toMatchObject(DENIED);
    } finally {
      for (const t of tuples) await deleteTuples(fgaClient, [t]).catch(() => {});
    }
  });
});

// Revoking deletes the share_link tuple. Authority is re-checked on every connect, so a disconnected
// guest cannot rejoin with the same, still structurally valid, token.
describe("blocking a guest's reconnect after revoke", () => {
  const guestCfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 };
  const LINK = "collab-revoke-link";
  const tuple = { user: `share_link:${LINK}`, relation: "edit_direct", object: `page:${PAGE}` };

  it("admits a guest while the tuple exists and rejects the same token after deletion", async () => {
    await writeTuples(fgaClient, [tuple]);
    const token = await mintGuestToken(guestCfg, {
      tenantId: "tenant_dev", shareLinkId: LINK, resource: { type: "page", id: PAGE }, capability: "edit",
    });
    try {
      const ok = await authenticate({ token, documentName: DOC });
      expect(ok.principal).toMatchObject({ kind: "guest", shareLinkId: LINK });
      expect(ok.readOnly).toBe(false);

      await deleteTuples(fgaClient, [tuple]);
      await expect(authenticate({ token, documentName: DOC })).rejects.toThrow(/denied|expired|forbidden/);
    } finally {
      await deleteTuples(fgaClient, [tuple]).catch(() => {});
    }
  });
});

// Only an edit link joins, and only while it still has edit on the page.
describe("which guest capability may join", () => {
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

  it("refuses view and comment guests", async () => {
    await writeTuples(fgaClient, [{ user: `share_link:${LINK}`, relation: "view_direct", object: `page:${PAGE}` }]);
    for (const capability of ["view", "comment"] as const) {
      await expect(authenticate({ token: await mint(capability), documentName: DOC }), capability).rejects.toMatchObject(DENIED);
    }
    await deleteTuples(fgaClient, [{ user: `share_link:${LINK}`, relation: "view_direct", object: `page:${PAGE}` }]).catch(() => {});
  });

  it("refuses a view token even when its link was given edit", async () => {
    await writeTuples(fgaClient, [editTuple]);
    try {
      await expect(authenticate({ token: await mint("view"), documentName: DOC })).rejects.toMatchObject(DENIED);
    } finally { await deleteTuples(fgaClient, [editTuple]).catch(() => {}); }
  });

  it("denies a token claiming edit when the link has only view authority", async () => {
    await writeTuples(fgaClient, [viewTuple]);
    await expect(authenticate({ token: await mint("edit"), documentName: DOC })).rejects.toThrow(/denied|expired|forbidden|access/);
    await deleteTuples(fgaClient, [viewTuple]).catch(() => {});
  });
});

// A space view link reads every published page in the space over HTTP, and joins none of their rooms.
describe("authenticating a space share-link token", () => {
  const guestCfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 };
  const SPACE = "sl-space-view";
  const LINK = "sl-link-view";
  const spaceGrant = { user: `share_link:${LINK}`, relation: "viewer", object: `space:${SPACE}` };
  const pageInSpace = { user: `space:${SPACE}`, relation: "space", object: `page:${PAGE}` };

  it("refuses a space view guest, with the same reason for a page in the space and one outside it", async () => {
    // Delete one at a time: a batch delete aborts if any tuple is already gone.
    for (const t of [spaceGrant, pageInSpace]) await deleteTuples(fgaClient, [t]).catch(() => {});
    await writeTuples(fgaClient, [spaceGrant, pageInSpace]);
    const token = await mintGuestToken(guestCfg, {
      tenantId: "tenant_dev", shareLinkId: LINK, resource: { type: "space", id: SPACE }, capability: "view",
    });
    try {
      expect(await check(fgaClient, `share_link:${LINK}`, "view", { type: "page", id: PAGE }, { current_time: new Date().toISOString() })).toBe(true);
      await expect(authenticate({ token, documentName: DOC })).rejects.toMatchObject(DENIED);
      await expect(authenticate({ token, documentName: "t:tenant_dev:p:not-in-space-xyz" })).rejects.toMatchObject(DENIED);
    } finally {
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
