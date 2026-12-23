import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fgaClient } from '@wikistead/authz'
import { ensurePersonalSpace } from '../routes/spaces.js'
import { mcpFixture, type McpFixture } from './helpers/mcp-fixture.js'

let f: McpFixture
let sub: string
let spaceId: string
let pageId: string
beforeAll(async () => {
  f = await mcpFixture('tnameclean')
  sub = await f.member('Writer')
  spaceId = await f.space(sub)
  pageId = await f.page(sub, spaceId, 'Before', { published: 'x' })
}, 60_000)
afterAll(async () => { await f?.close() }, 60_000)

const title = async () => (await f.admin<{ title: string }[]>`SELECT title FROM pages WHERE id = ${pageId}`)[0]!.title

describe('names are cleaned below the routes', () => {
  it('page titles are trimmed and empty or overlong ones are refused', async () => {
    expect((await f.http(sub, 'PATCH', `/pages/${pageId}`, { title: '  After  ' })).status).toBe(200)
    expect(await title()).toBe('After')
    for (const bad of [{ title: '   ' }, { title: '' }, {}, { title: 'x'.repeat(201) }]) {
      expect((await f.http(sub, 'PATCH', `/pages/${pageId}`, bad)).status, JSON.stringify(bad).slice(0, 30)).toBe(400)
    }
    expect(await title()).toBe('After')
    expect((await f.http(sub, 'PATCH', `/pages/${pageId}`, { title: '🙂'.repeat(200) })).status).toBe(200)
  })

  it('space names follow the same rule on create and rename', async () => {
    const made = await f.http(sub, 'POST', '/spaces', { name: '  Team  ' })
    expect(made).toMatchObject({ status: 201, body: { name: 'Team' } })
    for (const name of ['', '   ', 'x'.repeat(201)]) {
      expect((await f.http(sub, 'POST', '/spaces', { name })).status).toBe(400)
      expect((await f.http(sub, 'PATCH', `/spaces/${spaceId}`, { name })).status).toBe(400)
    }
  })

  it('a creator with an overlong name still gets a personal space', async () => {
    const long = await f.member('Long')
    // Simulate the first admin sign-in that creates the personal space, to test the name clamp.
    await f.admin`UPDATE tenants SET personal_space_pending = true WHERE id = ${f.tenant.id}`
    await ensurePersonalSpace(f.db, fgaClient, { tenantId: f.tenant.id, userId: long, name: 'n'.repeat(500), plan: 'pro', role: 'admin' })
    const [row] = await f.admin<{ name: string }[]>`SELECT name FROM spaces WHERE personal_owner_sub = ${long}`
    expect(row!.name).toBe('n'.repeat(200))
  })
})
