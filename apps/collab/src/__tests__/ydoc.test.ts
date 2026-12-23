// Needs a real Postgres: docker compose up -d postgres && pnpm --filter @wikistead/server migrate
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import * as Y from 'yjs'
import postgres from 'postgres'
import { loadYdoc, storeYdoc } from '../ydoc.js'
import { pool } from '../db.js'

// Shrink the 0-row retry backoff so the exhaustion tests run fast. It is read at call time.
process.env.YDOC_STORE_BACKOFF_MS = '1'

// Admin pool: bypasses RLS for test setup / teardown.
const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)

// The FGA seed only creates tuples, so the tests create their own space and page.
let testPageId: string
let testSpaceId: string
const TENANT = 'tenant_dev'

beforeAll(async () => {
  const [{ id: sid }] = await adminPool<[{ id: string }]>`
    INSERT INTO spaces (tenant_id, name) VALUES (${TENANT}, 'ydoc-test-space') RETURNING id
  `
  testSpaceId = sid
  const [{ id: pid }] = await adminPool<[{ id: string }]>`
    INSERT INTO pages (tenant_id, space_id, title)
    VALUES (${TENANT}, ${testSpaceId}, 'ydoc-test-page')
    RETURNING id
  `
  testPageId = pid
})

afterAll(async () => {
  await adminPool`DELETE FROM spaces WHERE id = ${testSpaceId}`  // CASCADE removes pages
  await adminPool.end()
  await pool.end()
})

// ── loadYdoc ────────────────────────────────────────────────────────────

describe('loadYdoc', () => {
  it('returns null for a page with no saved ydoc', async () => {
    const result = await loadYdoc(TENANT, testPageId)
    expect(result).toBeNull()
  })

  it('returns null for a non-existent page (RLS blocks, not throws)', async () => {
    const result = await loadYdoc(TENANT, 'nonexistent-page-xyz')
    expect(result).toBeNull()
  })
})

// ── storeYdoc ───────────────────────────────────────────────────────────

describe('storeYdoc', () => {
  it('stores ydoc binary and returns stored=true', async () => {
    const doc = new Y.Doc()
    doc.getText('content').insert(0, 'initial content')
    const state = Y.encodeStateAsUpdate(doc)

    const { stored } = await storeYdoc(TENANT, testPageId, state)
    expect(stored).toBe(true)

    const [row] = await adminPool<[{ ydoc: Buffer }]>`SELECT ydoc FROM pages WHERE id = ${testPageId}`
    expect(row.ydoc).toBeTruthy()
  })

  it('returns stored=false for a non-existent page (0-row UPDATE)', async () => {
    // Use a valid Yjs update: storeYdoc decodes it before the UPDATE, so raw bytes would fail
    // before the 0-row path is reached.
    const doc = new Y.Doc()
    doc.getText('content').insert(0, 'orphan write')
    const { stored } = await storeYdoc(TENANT, 'nonexistent-page-xyz', Y.encodeStateAsUpdate(doc))
    expect(stored).toBe(false)
  })

  it('marks the page has_unpublished_changes on a draft save (cheap sidebar-badge flag)', async () => {
    await adminPool`UPDATE pages SET has_unpublished_changes = false WHERE id = ${testPageId}`
    const doc = new Y.Doc()
    doc.getText('content').insert(0, 'edited draft')
    await storeYdoc(TENANT, testPageId, Y.encodeStateAsUpdate(doc))
    const [row] = await adminPool<[{ has_unpublished_changes: boolean }]>`
      SELECT has_unpublished_changes FROM pages WHERE id = ${testPageId}`
    expect(row.has_unpublished_changes).toBe(true)
  })

  it('clears has_unpublished_changes when the draft equals published_md', async () => {
    // The trailing debounced store after a publish carries the published content and must not
    // raise the badge again.
    const BODY = 'published and synced body'
    await adminPool`UPDATE pages SET published_md = ${BODY}, has_unpublished_changes = true WHERE id = ${testPageId}`
    const doc = new Y.Doc()
    doc.getText('content').insert(0, BODY)
    await storeYdoc(TENANT, testPageId, Y.encodeStateAsUpdate(doc))
    const [row] = await adminPool<[{ has_unpublished_changes: boolean }]>`
      SELECT has_unpublished_changes FROM pages WHERE id = ${testPageId}`
    expect(row.has_unpublished_changes).toBe(false)
    await adminPool`UPDATE pages SET published_md = NULL WHERE id = ${testPageId}` // restore fixture
  })

  it('does not enqueue search_outbox on a draft save', async () => {
    // Search indexes the published version only. Reindexing a draft would expose unpublished text.
    await adminPool`DELETE FROM search_outbox WHERE page_id = ${testPageId}`
    const doc = new Y.Doc()
    doc.getText('content').insert(0, 'draft-only body')
    const { stored } = await storeYdoc(TENANT, testPageId, Y.encodeStateAsUpdate(doc))
    expect(stored).toBe(true)
    const rows = await adminPool`SELECT id FROM search_outbox WHERE page_id = ${testPageId}`
    expect(rows).toHaveLength(0)
  })

  it('returns stored=false for a cross-tenant write (RLS blocks)', async () => {
    const [{ id: acmeSpace }] = await adminPool<[{ id: string }]>`
      INSERT INTO spaces (tenant_id, name) VALUES ('tenant_acme', 'ydoc-cross-tenant-space') RETURNING id
    `
    const [{ id: acmePage }] = await adminPool<[{ id: string }]>`
      INSERT INTO pages (tenant_id, space_id, title)
      VALUES ('tenant_acme', ${acmeSpace}, 'cross-tenant-test-ydoc')
      RETURNING id
    `
    try {
      const doc = new Y.Doc()
      doc.getText('content').insert(0, 'cross-tenant write')
      const { stored } = await storeYdoc(TENANT, acmePage, Y.encodeStateAsUpdate(doc))
      expect(stored).toBe(false)
    } finally {
      await adminPool`DELETE FROM spaces WHERE id = ${acmeSpace}`
    }
  })
})

// ── 0-row retry and exhaustion ─────────────────────────────────────────

describe('storeYdoc 0-row retry + exhaustion', () => {
  it('gives up after bounded retries without changing the stored bytes', async () => {
    // RLS blocks every attempt on a cross-tenant page.
    const [{ id: acmeSpace }] = await adminPool<[{ id: string }]>`
      INSERT INTO spaces (tenant_id, name) VALUES ('tenant_acme', 'ydoc-checkpoint-space') RETURNING id
    `
    const [{ id: acmePage }] = await adminPool<[{ id: string }]>`
      INSERT INTO pages (tenant_id, space_id, title, ydoc)
      VALUES ('tenant_acme', ${acmeSpace}, 'checkpoint', ${Buffer.from(Y.encodeStateAsUpdate((() => { const d = new Y.Doc(); d.getText('content').insert(0, 'ORIGINAL'); return d })()))})
      RETURNING id
    `
    try {
      const intruder = new Y.Doc(); intruder.getText('content').insert(0, 'should not land')
      const res = await storeYdoc(TENANT, acmePage, Y.encodeStateAsUpdate(intruder))
      expect(res.stored).toBe(false)
      expect(res.blocked).toBeFalsy() // the 0-row result is a different path from the empty-overwrite guard

      const [{ ydoc }] = await adminPool<[{ ydoc: Buffer }]>`SELECT ydoc FROM pages WHERE id = ${acmePage}`
      const check = new Y.Doc(); Y.applyUpdate(check, new Uint8Array(ydoc))
      expect(check.getText('content').toString()).toBe('ORIGINAL')
    } finally {
      await adminPool`DELETE FROM spaces WHERE id = ${acmeSpace}`
    }
  })

  it('returns stored=false for a page deleted while open', async () => {
    // Completing within the timeout shows the retries are bounded.
    const [{ id: sid }] = await adminPool<[{ id: string }]>`
      INSERT INTO spaces (tenant_id, name) VALUES (${TENANT}, 'ydoc-deleted-space') RETURNING id
    `
    const [{ id: pid }] = await adminPool<[{ id: string }]>`
      INSERT INTO pages (tenant_id, space_id, title) VALUES (${TENANT}, ${sid}, 'deleted-mid-session') RETURNING id
    `
    await adminPool`DELETE FROM pages WHERE id = ${pid}`
    try {
      const doc = new Y.Doc(); doc.getText('content').insert(0, 'edits after delete')
      const res = await storeYdoc(TENANT, pid, Y.encodeStateAsUpdate(doc))
      expect(res.stored).toBe(false)
    } finally {
      await adminPool`DELETE FROM spaces WHERE id = ${sid}`
    }
  }, 10_000)

  it('logs the exhaustion marker without document content', async () => {
    const [{ id: acmeSpace }] = await adminPool<[{ id: string }]>`
      INSERT INTO spaces (tenant_id, name) VALUES ('tenant_acme', 'ydoc-pii-space') RETURNING id
    `
    const [{ id: acmePage }] = await adminPool<[{ id: string }]>`
      INSERT INTO pages (tenant_id, space_id, title) VALUES ('tenant_acme', ${acmeSpace}, 'pii') RETURNING id
    `
    const SECRET = 'TOP_SECRET_DRAFT_CONTENT_42'
    const logged: string[] = []
    const orig = console.error
    console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')) }
    try {
      const doc = new Y.Doc(); doc.getText('content').insert(0, SECRET)
      await storeYdoc(TENANT, acmePage, Y.encodeStateAsUpdate(doc))
    } finally {
      console.error = orig
      await adminPool`DELETE FROM spaces WHERE id = ${acmeSpace}`
    }
    const marker = logged.find((l) => l.includes('ydoc_store_0row_exhausted'))
    expect(marker).toBeDefined()
    expect(logged.join('\n')).not.toContain(SECRET)
  })
})

// ── Empty-overwrite guard ────────────────────────────────────────────

describe('storeYdoc empty-overwrite guard', () => {
  it('blocks an empty flush from an unloaded doc and keeps the existing bytes', async () => {
    const real = new Y.Doc(); real.getText('content').insert(0, 'do not lose me')
    expect((await storeYdoc(TENANT, testPageId, Y.encodeStateAsUpdate(real))).stored).toBe(true)

    // a fresh doc that never loaded the page saves its empty state
    const res = await storeYdoc(TENANT, testPageId, Y.encodeStateAsUpdate(new Y.Doc()))
    expect(res.stored).toBe(false)
    expect(res.blocked).toBe(true)

    const binary = await loadYdoc(TENANT, testPageId)
    const check = new Y.Doc(); Y.applyUpdate(check, binary!)
    expect(check.getText('content').toString()).toBe('do not lose me')
  })

  it('allows clearing the page from a doc that loaded it', async () => {
    const real = new Y.Doc(); real.getText('content').insert(0, 'clear me legitimately')
    await storeYdoc(TENANT, testPageId, Y.encodeStateAsUpdate(real))

    const loaded = new Y.Doc(); Y.applyUpdate(loaded, (await loadYdoc(TENANT, testPageId))!)
    const t = loaded.getText('content'); t.delete(0, t.length)
    const res = await storeYdoc(TENANT, testPageId, Y.encodeStateAsUpdate(loaded))
    expect(res.stored).toBe(true)
    expect(res.blocked).toBeFalsy()

    const check = new Y.Doc(); Y.applyUpdate(check, (await loadYdoc(TENANT, testPageId))!)
    expect(check.getText('content').toString()).toBe('')
  })
})

// ── Round-trip: store then load into a fresh Y.Doc ──────────────────────

describe('ydoc round-trip', () => {
  it('loads stored content into a fresh Y.Doc', async () => {
    const srcDoc = new Y.Doc()
    srcDoc.getText('content').insert(0, 'hello collab persistence')
    const state = Y.encodeStateAsUpdate(srcDoc)

    const { stored } = await storeYdoc(TENANT, testPageId, state)
    expect(stored).toBe(true)

    const binary = await loadYdoc(TENANT, testPageId)
    expect(binary).not.toBeNull()

    const restoredDoc = new Y.Doc()
    Y.applyUpdate(restoredDoc, binary!)
    expect(restoredDoc.getText('content').toString()).toBe('hello collab persistence')
  })
})
