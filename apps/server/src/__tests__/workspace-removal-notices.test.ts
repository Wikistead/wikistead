// `claimOutboxBatch` skips workspaces in their removal window, so these three notice classes are admitted
// by name.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'

vi.setConfig({ testTimeout: 60_000 })
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { fgaClient } from '@wikistead/authz'
import type { EmailMessage } from '@wikistead/hooks'
import type { Tenant } from '@wikistead/types'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { enrolUnderSeatCap } from '../auth/invites.js'
import { acquireTenantDb } from '../db/index.js'
import { claimOutboxBatch } from '../db/outbox-lease.js'
import { drainEmailOutbox, enqueueEmailOutbox, type EmailOutboxRow } from '../email/outbox.js'
import { requestWorkspaceRemoval, restoreWorkspaceRemoval } from '../routes/workspace-removal.js'
import { runWorkspaceRemovalSweep } from '../tenant-sweep/removal.js'
import { LogicalSearchDriver } from '../search/index.js'
import {
  WORKSPACE_REMOVAL_NOTICE_CLASSES, WORKSPACE_REMOVAL_REQUESTED_CLASS, WORKSPACE_REMOVAL_REMINDER_CLASS, WORKSPACE_REMOVAL_RESTORED_CLASS,
} from '../email/workspace-removal-classes.js'
import { WEBHOOK_DISABLED_ADMIN_CLASS } from '../email/webhook-disabled-classes.js'
import { workspaceRemovalRequestedSubject, workspaceRemovalReminderSubject, workspaceRemovalRestoredSubject } from '../email/catalog.js'
import { LANGS } from '../locale.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!, { onnotice: () => {} })
const STAMP = Date.now().toString(36)
const quiet = () => {}
const log = { error: () => {} }

let app: FastifyInstance
let T: PrivateTenant
const asTenant = (p: PrivateTenant): Tenant => ({ id: p.id, slug: p.slug, plan: 'business', isolation: 'logical', seatQuantity: null })

const A1 = `wlocal_rmnoticesa1-${STAMP}`, A2 = `wlocal_rmnoticesa2-${STAMP}`, SUSPENDED = `wlocal_rmnoticess-${STAMP}`, MEMBER = `wlocal_rmnoticesm-${STAMP}`

async function enrol(s: string, role: 'member' | 'admin'): Promise<void> {
  const db = await acquireTenantDb(asTenant(T))
  try {
    await db.tx((tx) => enrolUnderSeatCap(tx, fgaClient, { id: T.id, plan: 'business', seatQuantity: null }, { sub: s, email: `${s}@mail.test`, name: s }, role, 'invite', 'local'))
  } finally { await db.release() }
}

const sent: { to: string; subject: string; text: string }[] = []
const capture = { send: async (m: EmailMessage) => { sent.push({ to: m.to, subject: m.subject, text: m.text ?? '' }) } } as never
const drain = () => drainEmailOutbox({ fallback: capture, log: () => {}, batch: 500 })
const mine = () => sent.filter((m) => [A1, A2, SUSPENDED, MEMBER, 'dev-user@trmnotices'].some((s) => m.to.startsWith(s)))
const queued = (cls?: string) => admin<{ member_sub: string; class: string }[]>`
  SELECT member_sub, class FROM email_outbox WHERE tenant_id = ${T.id} ${cls ? admin`AND class = ${cls}` : admin``} ORDER BY member_sub`

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  T = await privateTenant(admin, 'trmnotices')
  await enrol(A1, 'admin'); await enrol(A2, 'admin'); await enrol(SUSPENDED, 'admin'); await enrol(MEMBER, 'member')
  await admin`UPDATE members SET deactivated_at = now() WHERE tenant_id = ${T.id} AND sub = ${SUSPENDED}`
}, 60_000)

afterAll(async () => {
  await T.dispose()
  await admin.end(); await pool.end(); await app.close()
}, 60_000)

describe('the claim admits only the notice classes during removal', () => {
  it('claims only notice rows for a frozen workspace', async () => {
    await admin`DELETE FROM email_outbox WHERE tenant_id = ${T.id}`
    await admin`UPDATE tenants SET deleted_at = now() WHERE id = ${T.id}`
    await enqueueEmailOutbox([
      { tenantId: T.id, memberSub: A1, class: WORKSPACE_REMOVAL_REQUESTED_CLASS },
      { tenantId: T.id, memberSub: A1, class: WEBHOOK_DISABLED_ADMIN_CLASS, notificationId: 'wh-rmnotices' },
      { tenantId: T.id, memberSub: A2, class: 'mention' },
    ])
    const here = pool`AND tenant_id = ${T.id}`
    // Without the admission, a frozen workspace yields nothing.
    expect(await claimOutboxBatch<EmailOutboxRow>({ table: 'email_outbox', returning: ['id', 'tenant_id', 'class'], batch: 50, extraDue: here })).toEqual([])
    // With it: only the notice class.
    const claimed = await claimOutboxBatch<EmailOutboxRow>({
      table: 'email_outbox', returning: ['id', 'tenant_id', 'class'], batch: 50, extraDue: here, admitFrozenClasses: WORKSPACE_REMOVAL_NOTICE_CLASSES,
    })
    expect(claimed.map((r) => r.class)).toEqual([WORKSPACE_REMOVAL_REQUESTED_CLASS])
    // The other two stay queued.
    const left = await admin<{ claimed_at: Date | null; class: string }[]>`SELECT class, claimed_at FROM email_outbox WHERE tenant_id = ${T.id} AND class <> ${WORKSPACE_REMOVAL_REQUESTED_CLASS}`
    expect(left.map((r) => r.class).sort()).toEqual([WEBHOOK_DISABLED_ADMIN_CLASS, 'mention'].sort())
    expect(left.every((r) => r.claimed_at === null)).toBe(true)
    // After unfreezing, ordinary rows are claimable again.
    await admin`UPDATE tenants SET deleted_at = NULL WHERE id = ${T.id}`
    const open = await claimOutboxBatch<EmailOutboxRow>({ table: 'email_outbox', returning: ['id', 'tenant_id', 'class'], batch: 50, extraDue: here })
    expect(open.map((r) => r.class).sort()).toEqual([WEBHOOK_DISABLED_ADMIN_CLASS, 'mention'].sort())
    await admin`DELETE FROM email_outbox WHERE tenant_id = ${T.id}`
  })
})

describe('a removal request notifies every active admin', () => {
  it('queues one notice per active admin and sends them while frozen', async () => {
    await admin`DELETE FROM email_outbox WHERE tenant_id = ${T.id}`
    const r = await requestWorkspaceRemoval(asTenant(T), A1, log)
    expect(r.ok).toBe(true)
    const rows = (await queued(WORKSPACE_REMOVAL_REQUESTED_CLASS)).map((x) => x.member_sub)
    expect(rows.sort()).toEqual(['dev-user', A1, A2].sort())
    // An ordinary mail for the same workspace is queued alongside.
    await enqueueEmailOutbox([{ tenantId: T.id, memberSub: A2, class: WEBHOOK_DISABLED_ADMIN_CLASS, notificationId: 'wh-frozen-rmnotices' }])

    sent.length = 0
    await drain()
    const got = mine()
    expect(got.map((m) => m.to).sort(), 'only active admins should be notified').toEqual([`${A1}@mail.test`, `${A2}@mail.test`, 'dev-user@trmnotices.test'].sort())
    for (const m of got) {
      expect(m.subject).toContain(workspaceRemovalRequestedSubject('en'))
      expect(m.text, 'mail should include the purge date').toMatch(/deleted for good on .*20\d\d/)
    }
    // The ordinary row was not claimed and is still queued.
    const ordinary = await admin<{ claimed_at: Date | null }[]>`SELECT claimed_at FROM email_outbox WHERE tenant_id = ${T.id} AND class = ${WEBHOOK_DISABLED_ADMIN_CLASS}`
    expect(ordinary).toHaveLength(1)
    expect(ordinary[0]!.claimed_at).toBeNull()
    expect(await queued(WORKSPACE_REMOVAL_REQUESTED_CLASS), 'the notices are consumed').toEqual([])
  })

  it('queues nothing for a second request', async () => {
    const again = await requestWorkspaceRemoval(asTenant(T), A1, log)
    expect(again).toEqual({ ok: false, code: 'removal_already_scheduled' })
    expect(await queued(WORKSPACE_REMOVAL_REQUESTED_CLASS)).toEqual([])
  })
})

describe('the one-week reminder', () => {
  const deps = { fga: fgaClient, search: new LogicalSearchDriver() }
  it('queues one reminder per admin on day 23, once', async () => {
    await admin`DELETE FROM email_outbox WHERE tenant_id = ${T.id}`
    await admin`UPDATE tenants SET deleted_at = now() - interval '10 days', removal_reminder_enqueued_at = NULL WHERE id = ${T.id}`
    const early = await runWorkspaceRemovalSweep(admin, deps, { tenantIds: [T.id], log: quiet })
    expect(early.remindersQueued).toEqual([])
    expect(await queued(WORKSPACE_REMOVAL_REMINDER_CLASS)).toEqual([])

    await admin`UPDATE tenants SET deleted_at = now() - interval '24 days' WHERE id = ${T.id}`
    const first = await runWorkspaceRemovalSweep(admin, deps, { tenantIds: [T.id], log: quiet })
    expect(first.remindersQueued).toEqual([T.id])
    expect((await queued(WORKSPACE_REMOVAL_REMINDER_CLASS)).map((x) => x.member_sub).sort()).toEqual(['dev-user', A1, A2].sort())
    const second = await runWorkspaceRemovalSweep(admin, deps, { tenantIds: [T.id], log: quiet })
    expect(second.remindersQueued, 'no second reminder expected').toEqual([])
    expect(await queued(WORKSPACE_REMOVAL_REMINDER_CLASS)).toHaveLength(3)

    sent.length = 0
    await drain()
    const got = mine().filter((m) => m.subject.includes(workspaceRemovalReminderSubject('en')))
    expect(got.map((m) => m.to).sort()).toEqual([`${A1}@mail.test`, `${A2}@mail.test`, 'dev-user@trmnotices.test'].sort())
    expect(got[0]!.text).toContain('in about a week')
  })

  it('skips workspaces not scheduled or already being swept', async () => {
    await admin`UPDATE tenants SET deleted_at = NULL, removal_reminder_enqueued_at = NULL WHERE id = ${T.id}`
    expect((await runWorkspaceRemovalSweep(admin, deps, { tenantIds: [T.id], log: quiet })).remindersQueued).toEqual([])
  })
})

describe('restore', () => {
  it('sends the restored notice and resets the reminder', async () => {
    await admin`DELETE FROM email_outbox WHERE tenant_id = ${T.id}`
    await admin`UPDATE tenants SET deleted_at = now() - interval '24 days', removal_reminder_enqueued_at = now(), removal_sweep_started_at = NULL WHERE id = ${T.id}`
    const r = await restoreWorkspaceRemoval(asTenant(T), A1, log)
    expect(r).toEqual({ ok: true, paidPlanEnded: null })
    const [{ stamp }] = await admin<[{ stamp: Date | null }]>`SELECT removal_reminder_enqueued_at AS stamp FROM tenants WHERE id = ${T.id}`
    expect(stamp).toBeNull()
    expect((await queued(WORKSPACE_REMOVAL_RESTORED_CLASS)).map((x) => x.member_sub).sort()).toEqual(['dev-user', A1, A2].sort())
    sent.length = 0
    await drain()
    const got = mine().filter((m) => m.subject.includes(workspaceRemovalRestoredSubject('en')))
    expect(got).toHaveLength(3)
  })

  it('does not send a removal notice queued before the restore', async () => {
    await admin`DELETE FROM email_outbox WHERE tenant_id = ${T.id}`
    await enqueueEmailOutbox([{ tenantId: T.id, memberSub: A1, class: WORKSPACE_REMOVAL_REQUESTED_CLASS }])
    sent.length = 0
    await drain() // no removal is scheduled, so the builder skips it
    expect(mine()).toEqual([])
    expect(await queued(WORKSPACE_REMOVAL_REQUESTED_CLASS)).toEqual([])
  })
})

describe('translations', () => {
  it('has a subject for all twelve locales on all three notices', () => {
    expect(LANGS.length).toBe(12)
    for (const l of LANGS) {
      for (const f of [workspaceRemovalRequestedSubject, workspaceRemovalReminderSubject, workspaceRemovalRestoredSubject]) {
        expect(f(l).length, `${l}`).toBeGreaterThan(5)
        if (l !== 'en') expect(f(l), `${l} is translated`).not.toBe(f('en'))
      }
    }
  })
})
