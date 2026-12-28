// Inserts dev DB rows (spaces + pages) for local E2E use.
// FGA tuples are handled separately by infra/openfga/seed.ts.
// Run with: pnpm --filter @wikistead/server db:seed
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { encryptSecret } from '../../apps/server/src/auth/secret-crypto.js'
// Imported so the seed's subject prefix always matches the app's.
import { subjectPrefixFor } from '../../apps/server/src/routes/admin-connections.js'

;(async () => {
  const sql = postgres(process.env.DATABASE_ADMIN_URL!)

  // Space and page IDs must match the FGA tuples in infra/openfga/seed.ts
  await sql.begin(async (tx) => {
    await tx`SELECT set_config('app.tenant_id', 'tenant_dev', true)`
    // Reset state that an interrupted test run can leave behind on the shared test stack. Only
    // test-shaped rows are touched. The real fixtures are re-seeded below. Leftover members are
    // removed by `prune-test-tenants.ts`.
    //
    // The fixture tenant's plan is set here because specs must not change it. `db/registry.ts` caches tenant
    // rows for 30 seconds, so a spec that changes the plan affects whichever spec runs next.
    if (process.env.SEED_TENANT_PLAN) {
      await tx`UPDATE tenants SET plan = ${process.env.SEED_TENANT_PLAN} WHERE id = 'tenant_dev'`
      console.log(`seeded: tenant_dev / plan = ${process.env.SEED_TENANT_PLAN} (SEED_TENANT_PLAN)`)
    }
    // Abuse policy left armed by an interrupted suite would make every later publish return 422.
    await tx`UPDATE tenant_settings SET abuse_banned_words = '{}', abuse_shrink_ratio = NULL,
             abuse_publish_rate_link_max = NULL, abuse_publish_rate_session_max = NULL WHERE tenant_id = 'tenant_dev'`
    // Editor persona left by an interrupted onboarding test (it can hide the vim button).
    await tx`UPDATE members SET editor_chrome = NULL, editor_display_mode = NULL, editor_keymap = NULL
             WHERE tenant_id = 'tenant_dev' AND sub = 'dev-user'`
    // Orphan test pages that would leak into title, dictionary and search assertions.
    await tx`DELETE FROM pages WHERE tenant_id = 'tenant_dev' AND id <> 'demo'
             AND (title = 'Src' OR title LIKE 'Dict %' OR title LIKE 'PF %' OR title LIKE 'tplman%')`
    await tx`
      INSERT INTO spaces (id, tenant_id, name)
      VALUES ('demo_space', 'tenant_dev', 'Demo Space')
      ON CONFLICT (tenant_id, id) DO NOTHING
    `
    await tx`
      INSERT INTO pages (id, tenant_id, space_id, title, noindex)
      VALUES ('demo', 'tenant_dev', 'demo_space', 'Demo Page', false)
      ON CONFLICT (tenant_id, id) DO NOTHING
    `
    // Make `demo` the space's home page. Otherwise `HomeLanding` falls back to `/spaces/<id>`.
    await tx`
      UPDATE spaces SET home_page_id = 'demo' WHERE tenant_id = 'tenant_dev' AND id = 'demo_space'
    `
    // Admin member row matching the FGA seed (dev-user is tenant#admin), so the first-admin
    // bootstrap does not fire for this tenant.
    await tx`
      INSERT INTO members (tenant_id, sub, email, display_name, role, groups)
      -- The member has a group so that group features (grant picker, group name lookup) have data.
      VALUES ('tenant_dev', 'dev-user', 'dev@example.com', 'Dev User', 'admin', ARRAY['wiki Editors'])
      -- Update every seeded column on conflict so a row seeded with a wrong value gets corrected.
      ON CONFLICT (tenant_id, sub) DO UPDATE SET groups = EXCLUDED.groups, display_name = EXCLUDED.display_name
    `
    console.log('seeded: tenant_dev / demo_space / demo (page) / admin member')

    // Dev OIDC config with a placeholder issuer. The real IdP is configured per deployment.
    // client_secret is stored encrypted via the same helper the app uses.
    const clientSecret = process.env.OIDC_CLIENT_SECRET
    const issuer = process.env.DEV_OIDC_ISSUER || 'https://auth.example.com/'
    // A tenant can have several connections, and the seed updates the first one (by sort, id).
    const [existingOidc] = await tx<{ id: string }[]>`
      SELECT id FROM tenant_oidc WHERE tenant_id = 'tenant_dev' ORDER BY sort, id LIMIT 1`
    if (existingOidc) {
      await tx`
        UPDATE tenant_oidc SET issuer = ${issuer}, client_id = ${process.env.OIDC_CLIENT_ID!},
          client_secret_enc = ${clientSecret ? encryptSecret(clientSecret) : null},
          redirect_uri = ${process.env.OIDC_REDIRECT_URI!}, updated_at = now()
        WHERE id = ${existingOidc.id}`
    } else {
      // A new connection gets a subject prefix like one created in the admin screen. Set on insert
      // only: member subs are derived from the prefix, so adding one to an existing connection would
      // give every member a new sub on their next sign-in.
      const connId = randomUUID()
      await tx`
        INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, client_secret_enc, redirect_uri, trust_groups, subject_prefix)
        VALUES (${connId}, 'tenant_dev', ${issuer}, ${process.env.OIDC_CLIENT_ID!},
                ${clientSecret ? encryptSecret(clientSecret) : null}, ${process.env.OIDC_REDIRECT_URI!}, true,
                ${subjectPrefixFor(connId)})`
      // The connection mints prefixed subs, but the seeded admin uses the raw sub 'dev-user'. Link the
      // two, as a member would by linking the connection in account settings, so OIDC sign-in resolves.
      await tx`
        INSERT INTO member_identities (tenant_id, connection_id, external_subject, member_sub)
        VALUES ('tenant_dev', ${connId}, 'dev-user', 'dev-user')
        ON CONFLICT (tenant_id, connection_id, external_subject) DO NOTHING`
    }
    console.log('seeded: tenant_dev / tenant_oidc')

    // Optional dev config from env, re-applied on every `db:seed` so it survives a volume reset.
    // Each is applied only when its env var is set.
    const customDomain = process.env.DEV_CUSTOM_DOMAIN
    if (customDomain) {
      // Mark the custom domain verified, skipping the DNS-TXT challenge for local host routing.
      await tx`UPDATE tenants SET custom_domain = ${customDomain} WHERE id = 'tenant_dev'`
      // The placeholder token never passes the liveness sweep, so re-seeding resets its failure
      // counter. Set CUSTOM_DOMAIN_RECHECK_MS=0 to disable the sweep for long-running dev stacks.
      await tx`
        INSERT INTO custom_domains (tenant_id, domain, verification_token, status, verified_at, last_ok_at)
        VALUES ('tenant_dev', ${customDomain}, 'dev-seed-token', 'verified', now(), now())
        ON CONFLICT (tenant_id, domain) DO UPDATE SET status = 'verified', verified_at = now(),
          last_ok_at = now(), check_failures = 0, auto_demoted_at = NULL
      `
      console.log(`seeded: tenant_dev / custom_domain = ${customDomain} (verified)`)
    }

    // OIDC auto-enrollment policy (open | domain | groups | invite_only) + the groups allow-list. Lets a dev
    // exercise auto-enroll locally without re-configuring it after every reset.
    const enrollPolicy = process.env.DEV_ENROLL_POLICY
    if (enrollPolicy) {
      const groups = (process.env.DEV_ENROLL_ALLOWED_GROUPS ?? '').split(',').map((s) => s.trim()).filter(Boolean)
      await tx`
        INSERT INTO tenant_settings (tenant_id, enroll_policy, enroll_allowed_groups)
        VALUES ('tenant_dev', ${enrollPolicy}, ${groups})
        ON CONFLICT (tenant_id) DO UPDATE SET
          enroll_policy = EXCLUDED.enroll_policy, enroll_allowed_groups = EXCLUDED.enroll_allowed_groups
      `
      console.log(`seeded: tenant_dev / enroll_policy = ${enrollPolicy} (groups: ${groups.join(',') || 'none'})`)
    }

    // A verified enroll domain for the `domain` policy, skipping the DNS-TXT challenge.
    const enrollDomain = process.env.DEV_ENROLL_DOMAIN
    if (enrollDomain) {
      await tx`
        INSERT INTO enroll_domains (tenant_id, domain, verification_token, verified_at)
        VALUES ('tenant_dev', ${enrollDomain}, 'dev-seed-token', now())
        ON CONFLICT (tenant_id, domain) DO UPDATE SET verified_at = now()
      `
      console.log(`seeded: tenant_dev / enroll_domain = ${enrollDomain} (verified)`)
    }
  })

  await sql.begin(async (tx) => {
    await tx`SELECT set_config('app.tenant_id', 'tenant_acme', true)`
    await tx`
      INSERT INTO spaces (id, tenant_id, name)
      VALUES ('acme_space', 'tenant_acme', 'Acme Space')
      ON CONFLICT (tenant_id, id) DO NOTHING
    `
    await tx`
      INSERT INTO pages (id, tenant_id, space_id, title, noindex)
      VALUES ('acme_page', 'tenant_acme', 'acme_space', 'Acme Page', false)
      ON CONFLICT (tenant_id, id) DO NOTHING
    `
    await tx`
      INSERT INTO members (tenant_id, sub, email, display_name, role)
      VALUES ('tenant_acme', 'acme-admin', 'admin@acme.test', 'Acme Admin', 'admin')
      ON CONFLICT (tenant_id, sub) DO NOTHING
    `
    console.log('seeded: tenant_acme / acme_space / acme_page / admin member')
  })

  await sql.end()
})().catch((err) => { console.error(err); process.exit(1) })
