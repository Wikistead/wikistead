// The removal freeze has to hold on the collab socket too, which the HTTP request hook never sees.
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import postgres from "postgres";
import { mintMemberCollabToken } from "@wikistead/auth";
import { fgaClient, writeTuples, deleteTuples } from "@wikistead/authz";
import { authenticate, reauthorize } from "../authenticate.js";

const admin = postgres(process.env.DATABASE_ADMIN_URL!);
const T = "tenant_wsremoval";
const OTHER = "tenant_wsremovalb";
const DOC = `t:${T}:p:collab-wsremoval-page`;
const OTHER_DOC = `t:${OTHER}:p:collab-wsremoval-page`;
const EPHEMERAL = `t:${T}:p:collab-wsremoval-page:x:anchor1`;
const TUPLES = [T, OTHER].map((t) => ({ user: "user:dev-user", relation: "member", object: `tenant:${t}` }));

const setWindow = (id: string, on: boolean) =>
  admin`UPDATE tenants SET deleted_at = ${on ? new Date() : null} WHERE id = ${id}`;

beforeAll(async () => {
  for (const [id, slug] of [[T, "wsremoval"], [OTHER, "wsremovalb"]] as const) {
    await admin`INSERT INTO tenants (id, slug, plan) VALUES (${id}, ${slug}, 'business') ON CONFLICT (id) DO NOTHING`;
  }
  for (const t of TUPLES) await writeTuples(fgaClient, [t]).catch(() => {});
});
afterEach(async () => { await setWindow(T, false); await setWindow(OTHER, false); });
afterAll(async () => {
  for (const t of TUPLES) await deleteTuples(fgaClient, [t]).catch(() => {});
  await admin`DELETE FROM tenants WHERE id IN (${T}, ${OTHER})`.catch(() => {});
  await admin.end();
});

describe("collab honours the removal window", () => {
  it("is writable outside the window", async () => {
    expect((await authenticate({ token: "dev-token", documentName: DOC })).readOnly).toBe(false);
  });

  it("admits a connection read-only inside the window, and leaves another workspace writable", async () => {
    await setWindow(T, true);
    expect((await authenticate({ token: "dev-token", documentName: DOC })).readOnly).toBe(true);
    expect((await authenticate({ token: "dev-token", documentName: OTHER_DOC })).readOnly).toBe(false);
  });

  it("admits an editor read-only inside the window, and refuses a viewer", async () => {
    const page = "page:collab-wsremoval-page";
    const people = ["wsremoval-editor", "wsremoval-viewer"];
    const tuples = [
      ...people.map((sub) => ({ user: `user:${sub}`, relation: "member", object: `tenant:${T}` })),
      { user: `user:${people[0]}`, relation: "edit_direct", object: page },
      { user: `user:${people[1]}`, relation: "view_direct", object: page },
    ];
    for (const t of tuples) await writeTuples(fgaClient, [t]).catch(() => {});
    try {
      await setWindow(T, true);
      const [editor, viewer] = await Promise.all(people.map((sub) =>
        mintMemberCollabToken({ secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 }, { tenantId: T, sub, groups: [] })));
      const ctx = await authenticate({ token: editor, documentName: DOC });
      expect(ctx.readOnly).toBe(true);
      expect(await reauthorize(ctx, true, DOC)).toBe("keep");
      await expect(authenticate({ token: viewer, documentName: DOC })).rejects.toMatchObject({ reason: "access_denied" });
    } finally {
      for (const t of tuples) await deleteTuples(fgaClient, [t]).catch(() => {});
    }
  });

  it("refuses an ephemeral co-editing room inside the window", async () => {
    await setWindow(T, true);
    await expect(authenticate({ token: "dev-token", documentName: EPHEMERAL })).rejects.toThrow();
  });

  it("flips an open writable connection read-only at the next pass", async () => {
    const ctx = await authenticate({ token: "dev-token", documentName: DOC });
    expect(await reauthorize(ctx, false, DOC)).toBe("keep");
    await setWindow(T, true);
    expect(await reauthorize(ctx, false, DOC)).toBe("read-only");
    expect(await reauthorize(ctx, true, DOC), "an already read-only connection is kept").toBe("keep");
    expect(await reauthorize(ctx, false, EPHEMERAL)).toBe("close");
  });
});
