// A revoked space or folder link must close guest connections on child pages too. Expiry is otherwise
// only checked at connect time.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as Y from "yjs";
import IORedis from "ioredis";
import { Hocuspocus } from "@hocuspocus/server";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { mintGuestToken, mintMemberCollabToken } from "@wikistead/auth";
import { fgaClient, writeTuples, deleteTuples, deleteObjectTuples, type TupleInput } from "@wikistead/authz";
import { makeCollabConfig } from "../collab-config.js";
import { closeRevokedGuestConnections } from "../revoke.js";
import { withTenant } from "../db.js";

const cfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 };
const TENANT = "tenant_dev";

// Objects owned by this suite.
const SPACE = "collab-revoke-scope-space";
const FOLDER = "collab-revoke-scope-folder";
const CHILD = "collab-revoke-scope-child";
const CHILD_DOC = `t:${TENANT}:p:${CHILD}`;

const SUITE_TUPLES: TupleInput[] = [
  { user: `tenant:${TENANT}`, relation: "tenant", object: `space:${SPACE}` },
  { user: "user:dev-user", relation: "manager", object: `space:${SPACE}` },
  { user: `space:${SPACE}`, relation: "space", object: `page:${FOLDER}` },
  { user: `space:${SPACE}`, relation: "space", object: `page:${CHILD}` },
  { user: `page:${FOLDER}`, relation: "parent", object: `page:${CHILD}` },
  // Space inheritance and the folder cascade both reach published pages only.
  { user: "user:*", relation: "published", object: `page:${FOLDER}` },
  { user: "share_link:*", relation: "published", object: `page:${FOLDER}` },
  { user: "user:*", relation: "published", object: `page:${CHILD}` },
  { user: "share_link:*", relation: "published", object: `page:${CHILD}` },
];

const rateValkey = new IORedis(process.env.VALKEY_URL ?? "redis://localhost:6379", { lazyConnect: true });

let server: Hocuspocus;
let port: number;

beforeAll(async () => {
  for (const t of SUITE_TUPLES) await deleteTuples(fgaClient, [t]).catch(() => {});
  await writeTuples(fgaClient, SUITE_TUPLES);
  // The production configuration, minus the network-bound Database/Redis extensions.
  server = new Hocuspocus({
    quiet: true,
    stopOnSignals: false,
    ...makeCollabConfig({ rateValkey, extensions: [] }),
  });
  await server.listen(0);
  port = (server.server!.httpServer.address() as { port: number }).port;
});

afterAll(async () => {
  await server?.destroy().catch(() => {});
  for (const o of [`page:${CHILD}`, `page:${FOLDER}`, `space:${SPACE}`]) {
    await deleteObjectTuples(fgaClient, o).catch(() => {});
  }
  rateValkey.disconnect();
});

async function until(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return predicate();
}

const serverText = (name: string) => server.documents.get(name)?.getText("content").toString() ?? "";

/** The server-side connections in a room that belong to guests on `shareLinkId`. */
function guestConnections(name: string, shareLinkId: string): number {
  const doc = server.documents.get(name);
  if (!doc) return 0;
  return doc.getConnections().filter((c) => {
    const p = (c.context as { principal?: { kind?: string; shareLinkId?: string } } | undefined)?.principal;
    return p?.kind === "guest" && p.shareLinkId === shareLinkId;
  }).length;
}

function memberConnections(name: string): number {
  const doc = server.documents.get(name);
  if (!doc) return 0;
  return doc.getConnections().filter(
    (c) => (c.context as { principal?: { kind?: string } } | undefined)?.principal?.kind === "member",
  ).length;
}

interface Session { doc: Y.Doc; provider: HocuspocusProvider; close: () => void }

async function connect(token: string, documentName: string): Promise<Session> {
  const doc = new Y.Doc();
  const provider = new HocuspocusProvider({
    url: `ws://127.0.0.1:${port}`,
    name: documentName,
    token,
    document: doc,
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

/** Types into the client and reports whether the text reached the server within the wait. */
async function writeLands(s: Session, text: string): Promise<boolean> {
  s.doc.getText("content").insert(0, text);
  return until(() => serverText(CHILD_DOC).includes(text), 2500);
}

const guestToken = (shareLinkId: string, resource: { type: "page" | "space"; id: string }) =>
  mintGuestToken(cfg, { tenantId: TENANT, shareLinkId, resource, capability: "edit" });

// The tenant channel the API publishes revokes on (apps/server/src/collab-revoke.ts), and the
// legacy per-resource channel still accepted from older API servers.
const TENANT_CHANNEL = `wks:revoke:t:${TENANT}`;
const legacyChannel = (resourceId: string) => `wks:revoke:t:${TENANT}:p:${resourceId}`;

describe("revoke closes a guest on a child page of a revoked space or folder link", () => {
  const cases = [
    {
      name: "space edit link",
      link: "revoke-scope-space-edit",
      resource: { type: "space" as const, id: SPACE },
      tuple: { user: "share_link:revoke-scope-space-edit", relation: "editor", object: `space:${SPACE}` },
    },
    {
      name: "folder edit link (page link on the parent)",
      link: "revoke-scope-folder-edit",
      resource: { type: "page" as const, id: FOLDER },
      tuple: { user: "share_link:revoke-scope-folder-edit", relation: "edit_direct", object: `page:${FOLDER}` },
    },
  ];

  for (const c of cases) {
    for (const channel of [TENANT_CHANNEL, legacyChannel(c.resource.id)]) {
      it(`${c.name} is closed on ${channel === TENANT_CHANNEL ? "the tenant" : "the legacy"} channel`, async () => {
        await deleteTuples(fgaClient, [c.tuple]).catch(() => {});
        await writeTuples(fgaClient, [c.tuple]);
        const s = await connect(await guestToken(c.link, c.resource), CHILD_DOC);
        try {
          // The guest can write before the revoke.
          expect(await writeLands(s, `${c.link}-before`)).toBe(true);
          expect(guestConnections(CHILD_DOC, c.link)).toBe(1);

          // As revokeShareLink does: delete the tuple, then signal collab.
          await deleteTuples(fgaClient, [c.tuple]);
          closeRevokedGuestConnections(server.documents, channel, JSON.stringify({ shareLinkId: c.link }));

          expect(await until(() => guestConnections(CHILD_DOC, c.link) === 0, 3000)).toBe(true);
          // The client's reconnect is refused (tuple gone), so a later write never lands.
          expect(await writeLands(s, `${c.link}-after`)).toBe(false);
        } finally {
          s.close();
          await deleteTuples(fgaClient, [c.tuple]).catch(() => {});
        }
      });
    }
  }
});

describe("revoke stays scoped to the revoked link", () => {
  it("closes the revoked page link but keeps a member and another link's guest", async () => {
    const REVOKED = "revoke-scope-page-edit";
    const OTHER = "revoke-scope-other-space-edit";
    const revokedTuple = { user: `share_link:${REVOKED}`, relation: "edit_direct", object: `page:${CHILD}` };
    const otherTuple = { user: `share_link:${OTHER}`, relation: "editor", object: `space:${SPACE}` };
    await deleteTuples(fgaClient, [revokedTuple]).catch(() => {});
    await deleteTuples(fgaClient, [otherTuple]).catch(() => {});
    await writeTuples(fgaClient, [revokedTuple, otherTuple]);

    const revoked = await connect(await guestToken(REVOKED, { type: "page", id: CHILD }), CHILD_DOC);
    const other = await connect(await guestToken(OTHER, { type: "space", id: SPACE }), CHILD_DOC);
    const member = await connect(
      await mintMemberCollabToken(cfg, { tenantId: TENANT, sub: "dev-user", groups: [] }),
      CHILD_DOC,
    );
    try {
      expect(guestConnections(CHILD_DOC, REVOKED)).toBe(1);
      expect(guestConnections(CHILD_DOC, OTHER)).toBe(1);
      expect(memberConnections(CHILD_DOC)).toBe(1);

      await deleteTuples(fgaClient, [revokedTuple]);
      closeRevokedGuestConnections(server.documents, TENANT_CHANNEL, JSON.stringify({ shareLinkId: REVOKED }));

      expect(await until(() => guestConnections(CHILD_DOC, REVOKED) === 0, 3000)).toBe(true);
      expect(guestConnections(CHILD_DOC, OTHER)).toBe(1);
      expect(memberConnections(CHILD_DOC)).toBe(1);
      expect(await writeLands(other, "other-link-still-writes")).toBe(true);
      expect(await writeLands(member, "member-still-writes")).toBe(true);
    } finally {
      revoked.close(); other.close(); member.close();
      await deleteTuples(fgaClient, [revokedTuple]).catch(() => {});
      await deleteTuples(fgaClient, [otherTuple]).catch(() => {});
    }
  });
});

describe("an established guest connection does not outlive its link's expires_at", () => {
  const LINK = "revoke-scope-expiring-edit";
  // Collab reads the deadline from the share_links row, and the FGA condition refuses the reconnect.
  // createShareLink writes the same instant to both.
  async function insertRow(expiresAt: Date | null): Promise<void> {
    await withTenant(TENANT, async (tx) => {
      await tx`DELETE FROM share_links WHERE id = ${LINK}`;
      await tx`INSERT INTO share_links (id, tenant_id, resource_type, resource_id, capability, expires_at, created_by)
               VALUES (${LINK}, ${TENANT}, 'page', ${CHILD}, 'edit', ${expiresAt}, 'user:dev-user')`;
    });
  }
  async function cleanup(tuple: TupleInput): Promise<void> {
    await deleteTuples(fgaClient, [tuple]).catch(() => {});
    await withTenant(TENANT, (tx) => tx`DELETE FROM share_links WHERE id = ${LINK}`).catch(() => {});
  }

  it("is closed at the deadline and later writes are discarded", async () => {
    const expiresAt = new Date(Date.now() + 3000);
    const tuple: TupleInput = {
      user: `share_link:${LINK}`, relation: "edit_direct", object: `page:${CHILD}`,
      condition: { name: "non_expired", context: { expires_at: expiresAt.toISOString() } },
    };
    await cleanup(tuple);
    await writeTuples(fgaClient, [tuple]);
    await insertRow(expiresAt);
    const s = await connect(await guestToken(LINK, { type: "page", id: CHILD }), CHILD_DOC);
    try {
      expect(await writeLands(s, "expiring-link-before")).toBe(true);
      expect(guestConnections(CHILD_DOC, LINK)).toBe(1);
      const wait = expiresAt.getTime() - Date.now() + 1500;
      expect(await until(() => guestConnections(CHILD_DOC, LINK) === 0, wait)).toBe(true);
      expect(Date.now()).toBeGreaterThanOrEqual(expiresAt.getTime()); // not closed early
      expect(await writeLands(s, "expiring-link-after")).toBe(false);
    } finally {
      s.close();
      await cleanup(tuple);
    }
  }, 15000);

  it("does not close a link without expires_at", async () => {
    const tuple: TupleInput = { user: `share_link:${LINK}`, relation: "edit_direct", object: `page:${CHILD}` };
    await cleanup(tuple);
    await writeTuples(fgaClient, [tuple]);
    await insertRow(null);
    const s = await connect(await guestToken(LINK, { type: "page", id: CHILD }), CHILD_DOC);
    try {
      await new Promise((r) => setTimeout(r, 1500));
      expect(guestConnections(CHILD_DOC, LINK)).toBe(1);
      expect(await writeLands(s, "permanent-link-still-writes")).toBe(true);
    } finally {
      s.close();
      await cleanup(tuple);
    }
  });
});
