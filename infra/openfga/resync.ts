// fga:resync rebuilds the FGA tuples that can be derived from the app database (memberships, groups,
// the space and page hierarchy, personal spaces, published pages, trash and personal-template markers), in the
// shapes the runtime and infra/openfga/seed.ts write. Grants, role assignments, visibility markers,
// share links and template audiences exist only in FGA and are not rebuilt; space-creation and API-key
// defaults fall back to admin-only. Idempotent. Run after fga:bootstrap with DATABASE_URL / OPENFGA_* set.
import postgres from 'postgres'
import { OpenFgaClient } from '@openfga/sdk'
import type { TupleKey } from '@openfga/sdk'
// Shared with group-sync.ts: a different group id would make rebuilt memberships match no grants.
import { groupFgaId } from '@wikistead/authz'
import { grantsShouldBeRebuilt } from '../../apps/server/src/auth/member-suspension.js'

;(async () => {
  const apiUrl = process.env.OPENFGA_API_URL ?? 'http://localhost:8080'
  const storeId = process.env.OPENFGA_STORE_ID
  const modelId = process.env.OPENFGA_MODEL_ID
  if (!storeId) { console.error('OPENFGA_STORE_ID required (run fga:bootstrap first)'); process.exit(1) }
  const fga = new OpenFgaClient({ apiUrl, storeId, ...(modelId ? { authorizationModelId: modelId } : {}) })

  const dbUrl = process.env.DATABASE_ADMIN_URL ?? process.env.DATABASE_URL
  if (!dbUrl) { console.error('DATABASE_URL required'); process.exit(1) }
  const sql = postgres(dbUrl, { max: 1, onnotice: () => {} })

  // Write a tuple only if it is not already present.
  let wrote = 0
  async function ensure(t: TupleKey) {
    // one user on one object, bounded by the type's relation count.
    const { tuples } = await fga.read({ user: t.user, object: t.object })
    if ((tuples ?? []).some((x: { key?: TupleKey }) => x.key?.relation === t.relation && x.key?.user === t.user)) return
    await fga.write({ writes: [t] })
    wrote += 1
  }

  try {
    // 1/2. Tenant and group memberships. The space_creator and api_key_issue defaults are not
    // rebuilt: their columns no longer exist, so do not query them here.
    const members = await sql<{ tenant_id: string; sub: string; role: string; groups: string[] | null }[]>`
      SELECT tenant_id, sub, role, groups FROM members`
    for (const m of members) {
      await ensure({ user: `user:${m.sub}`, relation: 'member', object: `tenant:${m.tenant_id}` })
      if (m.role === 'admin') await ensure({ user: `user:${m.sub}`, relation: 'admin', object: `tenant:${m.tenant_id}` })
      // Same source syncMemberGroups writes from.
      for (const g of m.groups ?? []) {
        await ensure({ user: `user:${m.sub}`, relation: 'member', object: `group:${groupFgaId(m.tenant_id, g)}` })
      }
    }
    console.log(`members: ${members.length}`)

    // 3/4. spaces → hierarchy + the personal-space owner's manager grant and owner-only marker.
    const spaces = await sql<{ id: string; tenant_id: string; personal_owner_sub: string | null }[]>`
      SELECT id, tenant_id, personal_owner_sub FROM spaces`
    for (const s of spaces) {
      await ensure({ user: `tenant:${s.tenant_id}`, relation: 'tenant', object: `space:${s.id}` })
      if (s.personal_owner_sub) {
        await ensure({ user: `user:${s.personal_owner_sub}`, relation: 'manager', object: `space:${s.id}` })
        // Owner-only marker. Without it workspace admins would see the personal space.
        await ensure({ user: 'user:*', relation: 'personal', object: `space:${s.id}` })
      }
    }
    console.log(`spaces: ${spaces.length}`)

    // 5. Published pages only. Space-linking a draft would expose it to the whole space.
    const published = await sql<{ id: string; space_id: string }[]>`
      SELECT id, space_id FROM pages WHERE published_at IS NOT NULL`
    for (const p of published) {
      await ensure({ user: `space:${p.space_id}`, relation: 'space', object: `page:${p.id}` })
      await ensure({ user: 'user:*', relation: 'published', object: `page:${p.id}` })
      await ensure({ user: 'share_link:*', relation: 'published', object: `page:${p.id}` })
    }
    console.log(`published pages: ${published.length}`)

    // Every page, drafts and trash included: a page takes its folder's privacy through this tuple.
    const nested = await sql<{ id: string; parent_id: string }[]>`
      SELECT id, parent_id FROM pages WHERE parent_id IS NOT NULL`
    for (const p of nested) {
      await ensure({ user: `page:${p.parent_id}`, relation: 'parent', object: `page:${p.id}` })
    }
    console.log(`pages in a folder: ${nested.length}`)

    // 6. Trash is a marker on top of the page's other grants (restore deletes it). Trashed pages keep
    // published_at, so step 5 relinks them. Without the marker they would reappear after recovery.
    const trashed = await sql<{ id: string }[]>`
      SELECT id FROM pages WHERE deleted_root_id IS NOT NULL`
    for (const p of trashed) {
      await ensure({ user: 'user:*', relation: 'trashed', object: `page:${p.id}` })
      await ensure({ user: 'share_link:*', relation: 'trashed', object: `page:${p.id}` })
    }
    console.log(`trashed pages: ${trashed.length}`)

    // 7. Personal templates get the owner-only marker so tenant admins cannot read them. Space-scope
    // templates inherit `personal from space`, rebuilt above.
    const personalTemplates = await sql<{ id: string }[]>`
      SELECT id FROM templates WHERE scope = 'personal'`
    for (const t of personalTemplates) {
      await ensure({ user: 'user:*', relation: 'personal', object: `template:${t.id}` })
    }
    console.log(`personal templates: ${personalTemplates.length}`)
  } finally {
    await sql.end()
  }

  console.log(`fga:resync done — ${wrote} tuple(s) written. Not recovered (FGA-only): space grants, the space-creation default (space_creator), the API-key issuance default (api_key_issue), visibility/policy markers (private/restricted/frozen/public/comment_open/share-link), drafts' creator grant, share_links, custom role assignments.`)
})().catch((err) => { console.error(err); process.exit(1) })
