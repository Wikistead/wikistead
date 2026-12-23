// Uses its own tenant and removes every tuple: another test scans the store for orphans.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { OpenFgaClient } from '@openfga/sdk'
import { pool } from '../db/pool.js'
import { fgaClient, writeTuples, deleteTuples, groupFgaId } from '@wikistead/authz'
import { enqueueTupleDeletes, flushTupleDeletes, drainTupleOutbox, tupleOutboxBacklog } from '../db/tuple-outbox.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const T = `tupleoutbox_${STAMP}`
const SUB = `tupleoutbox-member-${STAMP}`
const GROUP = `tupleoutbox-group-${STAMP}`
const groupObject = () => `group:${groupFgaId(T, GROUP)}`
const intent = () => ({ subject: `user:${SUB}`, relation: 'member', object: groupObject() })

// A store whose deletes fail with a transport error (not a validation error), so
// `alreadyConverged` is false. Removals must not be blocked by such outages.
const brokenStore = () =>
  new OpenFgaClient({ apiUrl: 'http://127.0.0.1:9', storeId: process.env.OPENFGA_STORE_ID! })

const rowsFor = (sub: string) =>
  pool<{ id: string }[]>`SELECT id FROM fga_tuple_outbox WHERE tenant_id = ${T} AND subject = ${`user:${sub}`}`
const tupleExists = async () => {
  const res = await fgaClient.read({ user: `user:${SUB}`, relation: 'member', object: groupObject() })
  return (res.tuples ?? []).length > 0
}

beforeAll(async () => {
  await admin`INSERT INTO tenants (id, slug, plan, isolation) VALUES (${T}, ${T}, 'business', 'logical') ON CONFLICT (id) DO NOTHING`
})

afterAll(async () => {
  await deleteTuples(fgaClient, [{ user: `user:${SUB}`, relation: 'member', object: groupObject() }]).catch(() => {})
  await pool`DELETE FROM fga_tuple_outbox WHERE tenant_id = ${T}`
  await admin`DELETE FROM tenants WHERE id = ${T}`
  await admin.end()
})

describe('tuple outbox', () => {
  it('keeps a queue row for a tuple the store failed to delete', async () => {
    await writeTuples(fgaClient, [{ user: `user:${SUB}`, relation: 'member', object: groupObject() }])
    // The queue row commits with the removal's transaction.
    await pool.begin(async (tx) => { await enqueueTupleDeletes(tx as never, T, [intent()]) })
    // then the store call fails after commit
    await flushTupleDeletes(brokenStore(), T, [intent()])

    expect(await tupleExists(), 'the store is down, so the tuple is still there').toBe(true)
    const rows = await rowsFor(SUB)
    // Without the row this tuple could not be found again: its object survives and the member row is gone.
    expect(rows.length, 'queue row expected').toBe(1)
  })

  it('deletes the tuple and the row once the store is back', async () => {
    expect((await rowsFor(SUB)).length, 'the previous case left it waiting').toBe(1)
    const drained = await drainTupleOutbox(fgaClient)
    expect(drained, 'expected a drained row').toBeGreaterThanOrEqual(1)
    expect(await tupleExists(), 'the tuple is gone from the store').toBe(false)
    expect((await rowsFor(SUB)).length, 'and the row that tracked it is gone').toBe(0)
  })

  it('treats an already-deleted tuple as success', async () => {
    // Redelivery can find the tuple already gone. Use the flag (error text is unreliable), or such rows
    // retry forever and the queue depth stops meaning failures.
    const gone = { subject: `user:${SUB}-never-written`, relation: 'member', object: groupObject() }
    await pool.begin(async (tx) => { await enqueueTupleDeletes(tx as never, T, [gone]) })
    const drained = await drainTupleOutbox(fgaClient)
    expect(drained, 'converged delete should count as done').toBeGreaterThanOrEqual(1)
    expect((await rowsFor(`${SUB}-never-written`)).length, 'so its row does not come back forever').toBe(0)
  })

  it('keeps a row the store keeps refusing and reports its age', async () => {
    // Dropping undeliverable rows would hide the leftover tuples.
    const stuck = { subject: `user:${SUB}-stuck`, relation: 'member', object: groupObject() }
    await pool.begin(async (tx) => { await enqueueTupleDeletes(tx as never, T, [stuck]) })
    await pool`UPDATE fga_tuple_outbox SET created_at = now() - interval '3 hours'
                WHERE tenant_id = ${T} AND subject = ${stuck.subject}`
    await drainTupleOutbox(brokenStore())
    expect((await rowsFor(`${SUB}-stuck`)).length, 'the row waits rather than being thrown away').toBe(1)

    const backlog = await tupleOutboxBacklog()
    expect(backlog.waiting, 'waiting count').toBeGreaterThanOrEqual(1)
    expect(backlog.oldestAgeSeconds, 'oldest row age').toBeGreaterThan(3 * 3600 - 60)
    await pool`DELETE FROM fga_tuple_outbox WHERE tenant_id = ${T} AND subject = ${stuck.subject}`
  })

  it('deletes the other tuples when one is refused', async () => {
    // Deletes are per tuple because a batch is all-or-nothing: one converged tuple would fail the batch
    // with the converged flag set, and every row would be dropped while real tuples remain. Checked in
    // the store.
    const a = { subject: `user:${SUB}-a`, relation: 'member', object: groupObject() }
    const b = { subject: `user:${SUB}-b`, relation: 'member', object: groupObject() }
    await writeTuples(fgaClient, [{ user: b.subject, relation: b.relation, object: b.object }])
    await pool.begin(async (tx) => { await enqueueTupleDeletes(tx as never, T, [a, b]) })
    await drainTupleOutbox(fgaClient)
    const live = await fgaClient.read({ user: b.subject, relation: b.relation, object: b.object })
    expect((live.tuples ?? []).length, 'the real tuple is gone from the store').toBe(0)
    expect((await rowsFor(`${SUB}-a`)).length, 'the converged one is done').toBe(0)
    expect((await rowsFor(`${SUB}-b`)).length, 'and its row went with it').toBe(0)
  })

  it('rolls back the enqueue with its transaction', async () => {
    // Otherwise a rolled-back removal would still delete the tuple of a member who is still seated.
    const doomed = { subject: `user:${SUB}-rolledback`, relation: 'member', object: groupObject() }
    await pool.begin(async (tx) => {
      await enqueueTupleDeletes(tx as never, T, [doomed])
      throw new Error('the removal failed after the enqueue')
    }).catch(() => {})
    expect((await rowsFor(`${SUB}-rolledback`)).length, 'no row survives a removal that did not happen').toBe(0)
  })
})
