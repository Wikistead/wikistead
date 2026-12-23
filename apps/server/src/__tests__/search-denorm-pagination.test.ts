// `fga.read` returns 50 tuples plus a continuation token. Ignoring it drops later viewers, and stage 2
// cannot add them back.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import * as Y from 'yjs'
import { pool } from '../db/pool.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { buildSearchDoc } from '../search/doc-builder.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const TENANT = `tenant_dnp_${STAMP}`
const SPACE = `dnp-space-${STAMP}`
const PAGE = `dnp-page-${STAMP}`
// One page of tuples is 50. Go past it so the subject cannot be in the first page.
const PADDING = Array.from({ length: 60 }, (_, i) => `dnp-pad-${i}-${STAMP}`)          // space viewers
const TENANT_ONLY = Array.from({ length: 60 }, (_, i) => `dnp-tonly-${i}-${STAMP}`)     // tenant members only
const LATE_VIEWER = `zzz-late-viewer-${STAMP}` // sorts late on purpose
const LATE_ADMIN = `zzz-late-admin-${STAMP}`

const spaceTuples = [
  ...PADDING.map((sub) => ({ user: `user:${sub}`, relation: 'viewer', object: `space:${SPACE}` })),
  { user: `user:${LATE_VIEWER}`, relation: 'viewer', object: `space:${SPACE}` },
]
const tenantTuples = [
  ...TENANT_ONLY.map((sub) => ({ user: `user:${sub}`, relation: 'member', object: `tenant:${TENANT}` })),
  { user: `user:${LATE_ADMIN}`, relation: 'admin', object: `tenant:${TENANT}` },
]
const structureTuples = [
  { user: `tenant:${TENANT}`, relation: 'tenant', object: `space:${SPACE}` },
  { user: `space:${SPACE}`, relation: 'space', object: `page:${PAGE}` },
]

beforeAll(async () => {
  await admin`INSERT INTO tenants (id, slug, plan) VALUES (${TENANT}, ${TENANT}, 'free')`
  await admin`INSERT INTO spaces (id, tenant_id, name) VALUES (${SPACE}, ${TENANT}, 'Denorm')`
  const body = '# Denorm\n\nsearchable body\n'
  const d = new Y.Doc(); d.getText('content').insert(0, body)
  await admin`
    INSERT INTO pages (id, tenant_id, space_id, title, ydoc, published_md)
    VALUES (${PAGE}, ${TENANT}, ${SPACE}, 'Denorm', ${Buffer.from(Y.encodeStateAsUpdate(d))}, ${body})`
  // one at a time: OpenFGA rejects the whole batch if any tuple already exists
  for (const t of [...structureTuples, ...spaceTuples, ...tenantTuples]) await writeTuples(fgaClient, [t]).catch(() => {})
}, 180_000)

afterAll(async () => {
  for (const t of [...spaceTuples, ...tenantTuples, ...structureTuples]) await deleteTuples(fgaClient, [t]).catch(() => {})
  // Delete rows that reference the tenant first: outbox rows for a missing tenant can never drain.
  await admin`DELETE FROM search_outbox WHERE tenant_id = ${TENANT}`.catch(() => {})
  await admin`DELETE FROM audit_outbox WHERE tenant_id = ${TENANT}`.catch(() => {})
  await admin`DELETE FROM audit_log WHERE tenant_id = ${TENANT}`.catch(() => {})
  await admin`DELETE FROM pages WHERE tenant_id = ${TENANT}`.catch(() => {})
  await admin`DELETE FROM spaces WHERE tenant_id = ${TENANT}`.catch(() => {})
  await admin`DELETE FROM members WHERE tenant_id = ${TENANT}`.catch(() => {})
  await admin`DELETE FROM tenants WHERE id = ${TENANT}`.catch(() => {})
  await admin.end(); await pool.end()
}, 180_000)

describe('search viewer denormalisation reads past the first page of tuples', () => {
  it('includes a space viewer beyond the first 50 tuples', async () => {
    // Confirm the viewer is really missing from the first page.
    const firstPage = await fgaClient.read({ object: `space:${SPACE}` })
    expect(firstPage.continuation_token, 'should span more than one page').toBeTruthy()
    expect(
      (firstPage.tuples ?? []).some((t) => t.key?.user === `user:${LATE_VIEWER}`),
      'the viewer is not on the first page of tuples',
    ).toBe(false)

    const doc = await buildSearchDoc(admin, fgaClient, PAGE, TENANT)
    expect(doc).not.toBeNull()
    expect(doc!.viewerUsers, 'late viewer should be included').toContain(`user:${LATE_VIEWER}`)
  }, 60_000)

  it('includes tenant admins when members far outnumber them', async () => {
    // Not a pagination test (the tenant read asks only for `admin`). It checks that filter returns admins.
    const doc = await buildSearchDoc(admin, fgaClient, PAGE, TENANT)
    expect(doc!.viewerUsers).toContain(`user:${LATE_ADMIN}`)
    // A plain tenant member without a space grant is not a viewer.
    expect(doc!.viewerUsers).not.toContain(`user:${TENANT_ONLY[0]}`)
  }, 60_000)
})
