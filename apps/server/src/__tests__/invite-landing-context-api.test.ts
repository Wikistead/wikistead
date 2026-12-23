// GET /auth/invite-doors reports the inviter, workspace and role to the unauthenticated landing page,
// only for a live token and only from its own tenant. The inviter is named by display name only.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { createInvite } from '../auth/invites.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const INVITER = `inviter-ctx-${STAMP}`

let app: FastifyInstance
let pt: PrivateTenant
let other: PrivateTenant
let db: TenantDb
let otherDb: TenantDb
let roleId = ''
let memberNamedRoleId = ''

const asTenant = (t: PrivateTenant): Tenant => ({ id: t.id, slug: t.slug, plan: 'business', isolation: 'logical' }) as Tenant
const addr = (n: string) => `invctx-${n}-${STAMP}@e2e.test`
const doorsOf = (token: string, host = pt.H.host) =>
  app.inject({ method: 'GET', url: `/auth/invite-doors?token=${encodeURIComponent(token)}`, headers: { host } })

type Doors = { email: string | null; workspace: string; role: string; roleKind?: 'builtin' | 'custom'; inviter: string | null }

beforeAll(async () => {
  pt = await privateTenant(admin, 'tinvctx')
  other = await privateTenant(admin, 'tinvctxb')
  // The same subject belongs to both tenants under different display names, to catch lookups that
  // escape tenant scope.
  await admin`INSERT INTO members (tenant_id, sub, email, display_name, role)
    VALUES (${pt.id}, ${INVITER}, ${`ana-${STAMP}@acme.test`}, 'Ana Admin', 'admin'),
           (${other.id}, ${INVITER}, ${`ana-${STAMP}@other.test`}, 'Other Tenant Name', 'admin')
    ON CONFLICT (tenant_id, sub) DO UPDATE SET display_name = EXCLUDED.display_name`
  await admin`INSERT INTO tenant_settings (tenant_id, display_name) VALUES (${pt.id}, 'Acme Docs'), (${other.id}, 'Other Workspace')
    ON CONFLICT (tenant_id) DO UPDATE SET display_name = EXCLUDED.display_name`
  roleId = randomUUID()
  await admin`INSERT INTO roles (id, tenant_id, name, capabilities, scope) VALUES (${roleId}, ${pt.id}, 'writer', ${['view', 'edit'] as string[]}, 'tenant')`
  // A tenant may define a custom role named `member`, like the built-in tier.
  memberNamedRoleId = randomUUID()
  await admin`INSERT INTO roles (id, tenant_id, name, capabilities, scope) VALUES (${memberNamedRoleId}, ${pt.id}, 'member', ${['createSpaces'] as string[]}, 'tenant')`
  db = await acquireTenantDb(asTenant(pt))
  otherDb = await acquireTenantDb(asTenant(other))
  app = await buildApp()
  await app.ready()
}, 60_000)

afterAll(async () => {
  await db.release()
  await otherDb.release()
  await admin`DELETE FROM invites WHERE tenant_id IN (${pt.id}, ${other.id})`
  await admin`DELETE FROM roles WHERE id IN (${roleId}, ${memberNamedRoleId})`
  await admin`DELETE FROM tenant_settings WHERE tenant_id IN (${pt.id}, ${other.id})`
  await admin`DELETE FROM members WHERE sub = ${INVITER}`
  await pt.dispose()
  await other.dispose()
  await app.close()
  await admin.end()
  await pool.end()
}, 60_000)

const issue = (args: { on?: TenantDb; tenantId?: string; email: string | null; roleId?: string; invitedBy?: string }) =>
  createInvite(args.on ?? db, {
    tenantId: args.tenantId ?? pt.id, plan: 'business', invitedBy: args.invitedBy ?? INVITER, email: args.email,
    role: 'member', roleId: args.roleId ?? null, seatQuantity: null,
  })

describe('GET /auth/invite-doors context for a live token', () => {
  it('a live token names workspace, role and inviter from its own tenant', async () => {
    const { token } = await issue({ email: addr('live') })
    const res = await doorsOf(token)
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json() as Doors
    expect(body.workspace).toBe('Acme Docs')
    expect(body.role, 'built-in tier id').toBe('member')
    expect(body.roleKind, 'marked built-in').toBe('builtin')
    expect(body.inviter).toBe('Ana Admin')
    // Nothing from the other tenant.
    expect(res.body).not.toContain('Other Tenant Name')
    expect(res.body).not.toContain('Other Workspace')
    // Display name only, never address or subject.
    expect(res.body).not.toContain(INVITER)
    expect(res.body).not.toContain(`ana-${STAMP}@`)
  }, 60_000)

  it('a custom role is reported by its own name', async () => {
    const { token } = await issue({ email: addr('custom'), roleId })
    const body = (await doorsOf(token)).json() as Doors
    expect(body.role).toBe('writer')
    expect(body.roleKind, 'marked custom').toBe('custom')
  }, 60_000)

  it('a custom role named like a tier is still marked custom', async () => {
    // The name alone cannot tell them apart, and the page must not translate a custom name.
    const { token } = await issue({ email: addr('member-named'), roleId: memberNamedRoleId })
    const body = (await doorsOf(token)).json() as Doors
    expect(body.role).toBe('member')
    expect(body.roleKind).toBe('custom')
  }, 60_000)

  it('a missing inviter is null and the workspace falls back to its slug', async () => {
    await admin`DELETE FROM tenant_settings WHERE tenant_id = ${pt.id}`
    try {
      const { token } = await issue({ email: addr('nameless'), invitedBy: `gone-${STAMP}` })
      const body = (await doorsOf(token)).json() as Doors
      expect(body.inviter).toBeNull()
      expect(body.workspace).toBe(pt.slug)
    } finally {
      await admin`INSERT INTO tenant_settings (tenant_id, display_name) VALUES (${pt.id}, 'Acme Docs')
        ON CONFLICT (tenant_id) DO UPDATE SET display_name = EXCLUDED.display_name`
    }
  }, 60_000)

  it('an unknown token gets a bare 404', async () => {
    for (const token of ['', 'not-a-token', `inv_${randomUUID()}`]) {
      const res = await doorsOf(token)
      expect(res.statusCode, token).toBe(404)
      expect(res.json(), token).toMatchObject({ error: 'invite not available' })
    }
  }, 60_000)

  it('a revoked or expired token gets the same 404', async () => {
    const revoked = await issue({ email: addr('revoked') })
    await admin`UPDATE invites SET status = 'revoked' WHERE tenant_id = ${pt.id} AND email = ${addr('revoked')}`
    const expired = await issue({ email: addr('expired') })
    await admin`UPDATE invites SET expires_at = now() - interval '1 minute' WHERE tenant_id = ${pt.id} AND email = ${addr('expired')}`
    for (const token of [revoked.token, expired.token]) {
      const res = await doorsOf(token)
      expect(res.statusCode).toBe(404)
      expect(res.json()).toMatchObject({ error: 'invite not available' })
    }
  }, 60_000)

  it("another tenant's token on this host gets the same 404", async () => {
    const { token } = await issue({ on: otherDb, tenantId: other.id, email: addr('cross') })
    // On its own host the token is live.
    expect(((await doorsOf(token, other.H.host)).json() as Doors).workspace).toBe('Other Workspace')
    const res = await doorsOf(token, pt.H.host)
    expect(res.statusCode).toBe(404)
    expect(res.json()).toMatchObject({ error: 'invite not available' })
  }, 60_000)
})
