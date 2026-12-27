// A seat paused by the plan, or a member's own pending account deletion, keeps them out of every room.
// Neither changes OpenFGA, so both are read from the member row at connect and on every pass.
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import postgres from "postgres";
import { mintMemberCollabToken, mintGuestToken } from "@wikistead/auth";
import { fgaClient, writeTuples, deleteTuples, deleteObjectTuples } from "@wikistead/authz";

const db = vi.hoisted(() => ({ down: false }));
vi.mock("../db.js", async (original) => {
  const real = await original<typeof import("../db.js")>();
  return {
    ...real,
    withTenant: ((...args: Parameters<typeof real.withTenant>) =>
      db.down ? Promise.reject(new Error("connection refused")) : real.withTenant(...args)) as typeof real.withTenant,
  };
});
const { authenticate, reauthorize } = await import("../authenticate.js");
const { reauthorizeDocuments } = await import("../reauth.js");

const cfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 };
const admin = postgres(process.env.DATABASE_ADMIN_URL!);
const T = "tenant_heldmember";
const OTHER = "tenant_heldmemberb";
const PAGE = "collab-held-page";
const DOC = `t:${T}:p:${PAGE}`;
const HELD = "held-editor", FREE = "held-colleague", NO_ROW = "held-via-group";
const LINK = "held-guest-link";
const TUPLES = [
  ...[HELD, FREE, NO_ROW].flatMap((sub) => [
    { user: `user:${sub}`, relation: "member", object: `tenant:${T}` },
    { user: `user:${sub}`, relation: "edit_direct", object: `page:${PAGE}` },
  ]),
  { user: `share_link:${LINK}`, relation: "edit_direct", object: `page:${PAGE}` },
];
const token = (sub: string) => mintMemberCollabToken(cfg, { tenantId: T, sub, groups: [] });
const pause = () => admin`UPDATE members SET deactivated_at = now(), deactivation_reason = 'downgrade_freeze' WHERE tenant_id = ${T} AND sub = ${HELD}`;
const scheduleDeletion = () => admin`UPDATE members SET deletion_requested_at = now(), deletion_due_at = now() + interval '30 days' WHERE tenant_id = ${T} AND sub = ${HELD}`;

beforeAll(async () => {
  for (const [id, slug] of [[T, "heldmember"], [OTHER, "heldmemberb"]] as const) {
    await admin`INSERT INTO tenants (id, slug, plan) VALUES (${id}, ${slug}, 'business') ON CONFLICT (id) DO NOTHING`;
  }
  for (const sub of [HELD, FREE]) await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${T}, ${sub}, ${`${sub}@held.test`}, 'member') ON CONFLICT DO NOTHING`;
  // The same person is paused in another workspace throughout. That must not matter here.
  await admin`INSERT INTO members (tenant_id, sub, email, role, deactivated_at) VALUES (${OTHER}, ${FREE}, 'free@heldb.test', 'member', now()) ON CONFLICT DO NOTHING`;
  for (const t of TUPLES) await writeTuples(fgaClient, [t]).catch(() => {});
});
beforeEach(async () => {
  db.down = false;
  await admin`UPDATE members SET deactivated_at = NULL, deactivation_reason = NULL, deletion_requested_at = NULL, deletion_due_at = NULL WHERE tenant_id = ${T}`;
});
afterAll(async () => {
  for (const t of TUPLES) await deleteTuples(fgaClient, [t]).catch(() => {});
  await deleteObjectTuples(fgaClient, `page:${PAGE}`).catch(() => {});
  await admin`DELETE FROM members WHERE tenant_id IN (${T}, ${OTHER})`;
  await admin`DELETE FROM tenants WHERE id IN (${T}, ${OTHER})`.catch(() => {});
  await admin.end();
});

describe("a held member and collaboration rooms", () => {
  for (const [what, hold] of [["a paused seat", pause], ["a pending account deletion", scheduleDeletion]] as const) {
    it(`${what} cannot join, and an open connection closes at the next pass`, async () => {
      const open = await authenticate({ token: await token(HELD), documentName: DOC });
      expect(open.readOnly).toBe(false);
      expect(await reauthorize(open, false, DOC)).toBe("keep");
      await hold();
      await expect(authenticate({ token: await token(HELD), documentName: DOC })).rejects.toMatchObject({ reason: "access_denied" });
      await expect(authenticate({ token: await token(HELD), documentName: `${DOC}:x:a1` })).rejects.toMatchObject({ reason: "access_denied" });
      expect(await reauthorize(open, false, DOC)).toBe("close");
      expect(await reauthorize(open, true, DOC), "read-only too").toBe("close");
    });
  }

  it("joins again once the hold ends", async () => {
    await pause();
    await expect(authenticate({ token: await token(HELD), documentName: DOC })).rejects.toThrow();
    await admin`UPDATE members SET deactivated_at = NULL WHERE tenant_id = ${T} AND sub = ${HELD}`;
    expect((await authenticate({ token: await token(HELD), documentName: DOC })).readOnly).toBe(false);
  });

  it("does not affect colleagues, a member with no row, or guests", async () => {
    await pause();
    for (const sub of [FREE, NO_ROW]) {
      const ctx = await authenticate({ token: await token(sub), documentName: DOC });
      expect(await reauthorize(ctx, false, DOC), sub).toBe("keep");
    }
    const guest = await mintGuestToken(cfg, { tenantId: T, shareLinkId: LINK, resource: { type: "page", id: PAGE }, capability: "edit" });
    const ctx = await authenticate({ token: guest, documentName: DOC });
    expect(await reauthorize(ctx, false, DOC)).toBe("keep");
  });

  it("keeps an open connection while the row cannot be read, and refuses a new one", async () => {
    const context = await authenticate({ token: await token(HELD), documentName: DOC });
    const conn = { context, readOnly: false, closed: false, close() { this.closed = true; } };
    const rooms = new Map([[DOC, { getConnections: () => [conn] }]]);
    db.down = true;
    expect(await reauthorizeDocuments(rooms)).toMatchObject({ errors: 1, closed: 0 });
    expect(conn.closed).toBe(false);
    await expect(authenticate({ token: await token(HELD), documentName: DOC })).rejects.toThrow();
    db.down = false;
    await pause();
    expect(await reauthorizeDocuments(rooms)).toMatchObject({ errors: 0, closed: 1 });
    expect(conn.closed).toBe(true);
  });
});
