// Writes dev tuples. Re-run after container restarts when the OpenFGA datastore is in-memory.
// Requires OPENFGA_STORE_ID and OPENFGA_MODEL_ID (run bootstrap.ts first).
import { OpenFgaClient } from '@openfga/sdk'
import type { TupleKey, TupleKeyWithoutCondition } from '@openfga/sdk'

;(async () => {
  const fga = new OpenFgaClient({
    apiUrl: process.env.OPENFGA_API_URL ?? 'http://localhost:8080',
    storeId: process.env.OPENFGA_STORE_ID!,
    authorizationModelId: process.env.OPENFGA_MODEL_ID,
  })

  // Delete-then-write, one tuple at a time: FGA batches are all-or-nothing, so a batched delete would
  // fail as soon as the seed gains a tuple that does not exist yet.
  async function writeIdempotent(tuples: TupleKey[]) {
    for (const t of tuples) {
      const key: TupleKeyWithoutCondition = { user: t.user, relation: t.relation, object: t.object }
      try { await fga.write({ deletes: [key] }) } catch { /* tuple may not exist yet */ }
      await fga.write({ writes: [t] })
    }
  }

  // ── Tenant + space + page hierarchy ─────────────────────────────────────
  await writeIdempotent([
    { user: 'user:dev-user',      relation: 'admin',   object: 'tenant:tenant_dev'  },
    { user: 'user:dev-user',      relation: 'member',  object: 'tenant:tenant_dev'  },
    { user: 'tenant:tenant_dev#member', relation: 'space_creator', object: 'tenant:tenant_dev' }, // all-members-create default (a userset, because user:* would reach other tenants)
    { user: 'tenant:tenant_dev',  relation: 'tenant',  object: 'space:demo_space'   },
    { user: 'user:dev-user',      relation: 'manager', object: 'space:demo_space'   },
    { user: 'space:demo_space',   relation: 'space',   object: 'page:demo'          },
    // A space-linked page always carries the `published` marker pair, as publishPage writes it.
    { user: 'user:*',             relation: 'published', object: 'page:demo'        },
    { user: 'share_link:*',       relation: 'published', object: 'page:demo'        },
  ])
  console.log('wrote: tenant + space + page hierarchy')

  // ── Non-expiring view share link ─────────────────────────────────────────
  // Written without a condition, so the link never expires.
  // Revoke by deleting this tuple. It takes effect at the next onAuthenticate call.
  await writeIdempotent([
    { user: 'share_link:demo_view_perm', relation: 'view_direct', object: 'page:demo' }, // direct view grant → view_direct leaf
  ])
  console.log('wrote: non-expiring view share_link (demo_view_perm)')

  // ── Time-bounded edit share link (+1h) ───────────────────────────────────
  // Written with the non_expired condition, with expires_at stored in the tuple context.
  // OpenFGA evaluates current_time < expires_at at check time.
  const expiresAt = new Date(Date.now() + 3600_000).toISOString()
  await writeIdempotent([
    {
      user: 'share_link:demo_edit_temp', relation: 'edit_direct', object: 'page:demo', // direct edit grant → edit_direct leaf
      condition: { name: 'non_expired', context: { expires_at: expiresAt } },
    },
  ])
  console.log(`wrote: time-bounded edit share_link (demo_edit_temp, expires ${expiresAt})`)

  // ── Acme tenant for cross-tenant isolation tests ─────────────────────────
  await writeIdempotent([
    { user: 'user:acme-admin',    relation: 'admin',   object: 'tenant:tenant_acme' },
    // Provisioning writes both admin and member, because admin alone cannot sign in.
    { user: 'user:acme-admin',    relation: 'member',  object: 'tenant:tenant_acme' },
    { user: 'tenant:tenant_acme#member', relation: 'space_creator', object: 'tenant:tenant_acme' }, // all-members-create default
    { user: 'tenant:tenant_acme', relation: 'tenant',  object: 'space:acme_space'   },
    { user: 'user:acme-admin',    relation: 'manager', object: 'space:acme_space'   },
    { user: 'space:acme_space',   relation: 'space',   object: 'page:acme_page'     },
    { user: 'user:*',             relation: 'published', object: 'page:acme_page'   }, // space-linked ⟺ published
    { user: 'share_link:*',       relation: 'published', object: 'page:acme_page'   },
  ])
  console.log('wrote: acme tenant + space + page (cross-tenant isolation tests)')
})().catch((err) => { console.error(err); process.exit(1) })
