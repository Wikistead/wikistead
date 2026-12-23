// One-shot migration: `manage`/`edit`/`view` became computed relations, so direct grants stored on
// `manage`/`edit`/`view_base` are ignored by the model. Move each to its `*_direct` leaf. The public
// grant `view_base@user:*` stays where it is. Run after `fga:bootstrap` writes the new model, on
// persistent datastores only. Idempotent. Pages are enumerated from the database (OpenFGA has no list-all).
import postgres from 'postgres'
import { OpenFgaClient } from '@openfga/sdk'

const LEAF: Record<string, string> = { manage: 'manage_direct', edit: 'edit_direct', view_base: 'view_direct' }

;(async () => {
  const apiUrl = process.env.OPENFGA_API_URL ?? 'http://localhost:8080'
  const storeId = process.env.OPENFGA_STORE_ID
  const modelId = process.env.OPENFGA_MODEL_ID
  if (!storeId) { console.error('OPENFGA_STORE_ID required'); process.exit(1) }
  const fga = new OpenFgaClient({ apiUrl, storeId, ...(modelId ? { authorizationModelId: modelId } : {}) })

  const dbUrl = process.env.DATABASE_ADMIN_URL ?? process.env.DATABASE_URL!
  const sql = postgres(dbUrl, { max: 1, onnotice: () => {} })
  const pages = await sql<{ id: string }[]>`SELECT id FROM pages`
  await sql.end()

  let moved = 0
  let published = 0
  for (const { id } of pages) {
    // Read every page of results. A truncated read would leave grants unmoved and could miss the
    // `space` link, making a published page look like a draft.
    const tuples: { key?: { user?: string; relation?: string; object?: string } }[] = []
    {
      let continuationToken: string | undefined
      do {
        const res = await (fga as any).read({ object: `page:${id}` }, { ...(continuationToken ? { continuationToken } : {}) })
        tuples.push(...(res.tuples ?? []))
        continuationToken = res.continuation_token || undefined
      } while (continuationToken)
    }
    type Cond = { name: string; context: Record<string, unknown> }
    const writes: { user: string; relation: string; object: string; condition?: Cond }[] = []
    const deletes: { user: string; relation: string; object: string }[] = []
    // A published page (one with a `page#space` link) needs the `published` marker pair so its children
    // keep inheriting folder grants. Drafts get none and stay creator-only.
    const keys = (tuples ?? []).map((t: { key?: { user?: string; relation?: string; object?: string; condition?: Cond } }) => t.key)
      .filter((k): k is { user: string; relation: string; object: string; condition?: Cond } => !!k?.user && !!k?.relation && !!k?.object)
    // Index every existing tuple first so a partly migrated store does not get duplicate writes
    // (OpenFGA rejects them).
    const existing = new Set(keys.map((k) => `${k.user}|${k.relation}|${k.object}`))
    const hasSpace = keys.some((k) => k.relation === 'space')
    for (const k of keys) {
      const leaf = LEAF[k.relation]
      if (!leaf) continue // not a grant relation
      // view_base@user:* is the public grant and stays on view_base.
      if (k.relation === 'view_base' && k.user === 'user:*') continue
      // Keep the `non_expired` condition, or an expiring share link would become permanent.
      if (!existing.has(`${k.user}|${leaf}|${k.object}`)) {
        writes.push({ user: k.user, relation: leaf, object: k.object, ...(k.condition ? { condition: k.condition } : {}) })
      }
      deletes.push({ user: k.user, relation: k.relation, object: k.object })
    }
    if (hasSpace && !existing.has(`user:*|published|page:${id}`)) writes.push({ user: 'user:*', relation: 'published', object: `page:${id}` })
    if (hasSpace && !existing.has(`share_link:*|published|page:${id}`)) writes.push({ user: 'share_link:*', relation: 'published', object: `page:${id}` })
    const publishedWrites = writes.filter((w) => w.relation === 'published').length
    if (writes.length === 0 && deletes.length === 0) continue
    // All writes before any delete, so a crash leaves a superset of grants behind. Chunked
    // because OpenFGA rejects batches over max_tuples_per_write (default 100).
    const CHUNK = 100
    for (let i = 0; i < writes.length; i += CHUNK) {
      const part = writes.slice(i, i + CHUNK)
      await fga.write({ writes: part }).catch((e: unknown) => { console.error(`write failed for page:${id}`, e); throw e })
    }
    for (let i = 0; i < deletes.length; i += CHUNK) {
      const part = deletes.slice(i, i + CHUNK)
      await fga.write({ deletes: part }).catch((e: unknown) => { console.error(`delete failed for page:${id}`, e); throw e })
    }
    moved += writes.length - publishedWrites
    published += publishedWrites
    console.error(`page:${id}: moved ${writes.length - publishedWrites} grant(s) to *_direct` + (publishedWrites ? `, +${publishedWrites} published marker(s)` : ''))
  }
  console.log(`migrate-direct-leaves: moved ${moved} grant tuple(s) + ${published} published marker(s) across ${pages.length} page(s)`)
})().catch((err) => { console.error(err); process.exit(1) })
