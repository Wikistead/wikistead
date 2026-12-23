// One-shot migration: `comment` became a computed relation with `comment_direct` as the write target,
// so direct grants stored on `comment` are ignored by the model (and by the search viewer list). Move
// every `page#comment@user/group` tuple to `comment_direct`. Run after `fga:bootstrap` on persistent
// datastores only. Idempotent, with the same shape as migrate-direct-leaves.ts.
import postgres from 'postgres'
import { OpenFgaClient } from '@openfga/sdk'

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
  for (const { id } of pages) {
    // Read every page of results, or grants past the first page are left unmigrated.
    const tuples: { key?: { user?: string; relation?: string; object?: string } }[] = []
    {
      let continuationToken: string | undefined
      do {
        const res = await (fga as any).read({ object: `page:${id}` }, { ...(continuationToken ? { continuationToken } : {}) })
        tuples.push(...(res.tuples ?? []))
        continuationToken = res.continuation_token || undefined
      } while (continuationToken)
    }
    const keys = (tuples ?? [])
      .map((t: { key?: { user?: string; relation?: string; object?: string } }) => t.key)
      .filter((k: { user?: string; relation?: string; object?: string } | undefined): k is { user: string; relation: string; object: string } => !!k?.user && !!k?.relation && !!k?.object)
    const existing = new Set(keys.map((k: { user: string; relation: string; object: string }) => `${k.user}|${k.relation}|${k.object}`))
    const writes: { user: string; relation: string; object: string }[] = []
    const deletes: { user: string; relation: string; object: string }[] = []
    for (const k of keys) {
      if (k.relation !== 'comment') continue // only the old direct comment grants move
      if (!existing.has(`${k.user}|comment_direct|${k.object}`)) {
        writes.push({ user: k.user, relation: 'comment_direct', object: k.object })
      }
      deletes.push({ user: k.user, relation: 'comment', object: k.object })
    }
    if (writes.length === 0 && deletes.length === 0) continue
    // All writes before any delete, so a crash leaves a superset behind. Chunked because
    // OpenFGA rejects batches over max_tuples_per_write (default 100).
    const CHUNK = 100
    for (let i = 0; i < writes.length; i += CHUNK) {
      const part = writes.slice(i, i + CHUNK)
      await fga.write({ writes: part }).catch((e: unknown) => { console.error(`write failed for page:${id}`, e); throw e })
    }
    for (let i = 0; i < deletes.length; i += CHUNK) {
      const part = deletes.slice(i, i + CHUNK)
      await fga.write({ deletes: part }).catch((e: unknown) => { console.error(`delete failed for page:${id}`, e); throw e })
    }
    moved += deletes.length
  }
  console.error(`migrated ${moved} comment grant tuple(s) to comment_direct`)
})().catch((e) => { console.error(e); process.exit(1) })
