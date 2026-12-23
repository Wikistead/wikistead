import postgres from "postgres";
import { randomUUID } from "node:crypto";
import { seedFixtures, seedFgaFixtures, E2E } from "./fixtures";
import { startE2eIssuer } from "./oidc-issuer";
import { warmWebServers } from "./warm-web";
// @ts-expect-error: repo-root JS helper, no types
import { e2ePorts } from "../../scripts/test-stack-ports.mjs";

// Issuer port and redirect origin of the e2e stack.
const P = e2ePorts();

// Runs once before the suite: seeds security fixtures and starts a minimal OIDC issuer so login.spec
// can drive a real browser login through the same-origin proxy. The issuer issues sub "dev-user"
// (already a tenant member via fga:seed) and tenant_dev's OIDC config points at it. The issuer is
// unref'd and exits with the Playwright process.
const CLIENT_ID = "e2e-client";
const REDIRECT = `http://dev.localhost:${P.web}/auth/callback`;

export default async function globalSetup() {
  await seedFixtures();
  // Re-write the shared demo/acme FGA tuples every run, so a run broken by a spec that deleted one
  // recovers here.
  await seedFgaFixtures();

  // Fixed port so the API process can reference the issuer via static env (PLATFORM_OIDC_ISSUER). It
  // serves both tenant_oidc (login.spec) and the platform IdP used by invites.
  const issuer = await startE2eIssuer({ clientId: CLIENT_ID, sub: "dev-user", port: P.issuer });

  // Point tenant_dev's OIDC config at the issuer (public client, no client auth). The admin pool
  // bypasses RLS.
  const sql = postgres(E2E.pgAdmin);
  try {
    // Remove tenants left by the old signup spec. Signup also creates a starter space, and
    // `spaces_tenant_id_fkey` blocks the tenant delete while it exists. If this throws, globalSetup
    // fails the whole run.
    const stale = await sql<{ id: string }[]>`SELECT id FROM tenants WHERE slug LIKE 'e2esignup%'`;
    for (const t of stale) {
      await sql`DELETE FROM pages WHERE space_id IN (SELECT id FROM spaces WHERE tenant_id = ${t.id})`;
      await sql`DELETE FROM spaces WHERE tenant_id = ${t.id}`;
      await sql`DELETE FROM invites WHERE tenant_id = ${t.id}`;
      await sql`DELETE FROM members WHERE tenant_id = ${t.id}`;
      await sql`DELETE FROM tenant_login_prefs WHERE tenant_id = ${t.id}`;
      await sql`DELETE FROM tenant_oidc WHERE tenant_id = ${t.id}`;
      await sql`DELETE FROM tenants WHERE id = ${t.id}`;
    }
    // Clear invite-test artifacts so each run grants membership fresh (invite.spec mints invitees as
    // sub "inv-<ts>" in tenant_dev).
    await sql`DELETE FROM invites WHERE tenant_id = ${E2E.tenant}`;
    await sql`DELETE FROM members WHERE tenant_id = ${E2E.tenant} AND sub LIKE 'inv-%'`;
    // The onboarding spec changes the shared dev member's editor chrome preference and restores it in
    // afterEach. A killed run can leave a persona applied that hides the vim button. Reset to the
    // default here.
    await sql`
      UPDATE members SET editor_chrome = NULL, editor_display_mode = NULL, editor_keymap = NULL,
                         onboarding_completed_at = COALESCE(onboarding_completed_at, now())
      WHERE tenant_id = ${E2E.tenant} AND sub = 'dev-user'`;
    await sql`DELETE FROM members WHERE tenant_id = ${E2E.tenant} AND sub LIKE 'gate-%'`;
    // tenant_oidc allows several connections per tenant (uuid PK), so idempotence goes through the
    // first connection (ORDER BY sort, id), the same row legacy reads pick.
    const [oidcRow] = await sql<{ id: string }[]>`
      SELECT id FROM tenant_oidc WHERE tenant_id = ${E2E.tenant} ORDER BY sort, id LIMIT 1`;
    if (oidcRow) {
      await sql`
        UPDATE tenant_oidc SET issuer = ${issuer.url}, client_id = ${CLIENT_ID}, client_secret_enc = NULL,
          scopes = 'openid email profile', redirect_uri = ${REDIRECT}, enabled = true, updated_at = now()
        WHERE id = ${oidcRow.id}`;
    } else {
      await sql`
        INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, client_secret_enc, scopes, redirect_uri, trust_groups)
        VALUES (${randomUUID()}, ${E2E.tenant}, ${issuer.url}, ${CLIENT_ID}, NULL, 'openid email profile', ${REDIRECT}, true)`;
    }
  } finally {
    await sql.end();
  }

  // Last, so the dev-token root can resolve the seeded tenant and the real-auth root its OIDC row.
  // Both servers are warmed because each runs its own optimizer (see the realauth cacheDir in
  // playwright.config.ts).
  await warmWebServers([`http://dev.localhost:${P.web}`, `http://dev.localhost:${P.webReal}`]);
}
