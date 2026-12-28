// Shared fixture for the MCP tool suites: the real app, a private tenant and members using real
// `wks_` API keys.
import { randomUUID } from 'node:crypto'
import IORedis from 'ioredis'
import postgres, { type Sql } from 'postgres'
import * as Y from 'yjs'
import type { FastifyInstance } from 'fastify'
import type { Tenant } from '@wikistead/types'
import { mintConnectedMcpToken } from './mcp-connection.js'
import { deleteTuples, fgaClient, writeTuples, type TupleInput } from '@wikistead/authz'
import { acquireTenantDb, type TenantDb } from '../../db/index.js'
import { buildApp } from '../../app.js'
import { decodeYdocContent } from '../../ydoc-content.js'
import { createApiKey } from '../../routes/api-keys.js'
import { createPage, publishPage } from '../../routes/pages.js'
import { createSpace } from '../../routes/spaces.js'
import { privateTenant, type PrivateTenant } from './private-tenant.js'
import { memberTuples } from './membership.js'

export const encodeDraft = (text: string): Buffer => {
  const doc = new Y.Doc()
  doc.getText('content').insert(0, text)
  return Buffer.from(Y.encodeStateAsUpdate(doc))
}

export interface ToolAnswer { status: number; text: string; isError: boolean; rpcError?: { code: number; message: string } }

export interface McpFixture {
  app: FastifyInstance
  db: TenantDb
  admin: Sql
  valkey: IORedis
  tenant: PrivateTenant
  /** Seat a member with a display name. The returned sub is unique to this run. */
  member: (name: string) => Promise<string>
  grant: (tuples: TupleInput[]) => Promise<void>
  key: (sub: string, scope?: 'read' | 'write') => Promise<string>
  rpc: (key: string, method: string, params?: object) => Promise<{ status: number; body: Record<string, unknown> }>
  tool: (sub: string, name: string, args?: object, scope?: 'read' | 'write') => Promise<ToolAnswer>
  /** REST as any member, through the same kind of key. */
  http: (sub: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: object) => Promise<{ status: number; body: unknown }>
  space: (sub: string, name?: string) => Promise<string>
  /** A page with `draft` in it, published with `published` when that is given. */
  page: (sub: string, spaceId: string, title: string, opts?: { published?: string; draft?: string; parentId?: string }) => Promise<string>
  setDraft: (pageId: string, text: string) => Promise<void>
  close: () => Promise<void>
}

export async function mcpFixture(slug: string, plan = 'pro'): Promise<McpFixture> {
  const admin = postgres(process.env.DATABASE_ADMIN_URL!, { onnotice: () => {} })
  const valkey = new IORedis(process.env.VALKEY_URL!)
  const tenant = await privateTenant(admin, slug, { plan })
  const asTenant = { id: tenant.id, slug: tenant.slug, plan, isolation: 'logical' } as Tenant
  const app = await buildApp()
  await app.ready()
  const db = await acquireTenantDb(asTenant)
  const granted: TupleInput[] = []
  const keys = new Map<string, string>()

  const grant = async (tuples: TupleInput[]) => { for (const t of tuples) { await writeTuples(fgaClient, [t]); granted.push(t) } }
  await grant([{ user: `tenant:${tenant.id}#member`, relation: 'space_creator', object: `tenant:${tenant.id}` }]).catch(() => {})

  const f: McpFixture = {
    app, db, admin, valkey, tenant, grant,
    async member(name) {
      const sub = `${name.toLowerCase().replace(/\s+/g, '-')}-${randomUUID().slice(0, 8)}`
      await admin`INSERT INTO members (tenant_id, sub, email, display_name, role) VALUES (${tenant.id}, ${sub}, ${`${sub}@${slug}.test`}, ${name}, 'member')`
      await grant(memberTuples(tenant.id, [sub]))
      return sub
    },
    async key(sub, scope = 'write') {
      const id = `${sub}:${scope}`
      let k = keys.get(id)
      if (!k) {
        k = (await createApiKey(db, { tenantId: tenant.id, plan, ownerUserId: sub, name: id, scope })).plaintext
        keys.set(id, k)
      }
      return k
    },
    async rpc(key, method, params) {
      const res = await app.inject({
        method: 'POST', url: '/mcp', headers: { host: tenant.H.host, authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        payload: { jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) },
      })
      return { status: res.statusCode, body: res.json() as Record<string, unknown> }
    },
    async tool(sub, name, args = {}, scope = 'write') {
      const { status, body } = await f.rpc(await f.key(sub, scope), 'tools/call', { name, arguments: args })
      const result = body.result as { content: { text: string }[]; isError?: boolean } | undefined
      return { status, text: result?.content[0]?.text ?? '', isError: result?.isError === true, ...(body.error ? { rpcError: body.error as { code: number; message: string } } : {}) }
    },
    async http(sub, method, url, body) {
      const res = await app.inject({
        method, url: `/v1${url}`,
        headers: { host: tenant.H.host, authorization: `Bearer ${await f.key(sub)}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { payload: body } : {}),
      })
      return { status: res.statusCode, body: res.body ? (JSON.parse(res.body) as unknown) : null }
    },
    async space(sub, name = 'Space') {
      return (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: sub, name, plan })).id
    },
    async setDraft(pageId, text) {
      await admin`UPDATE pages SET ydoc = ${encodeDraft(text)}, has_unpublished_changes = (published_md IS DISTINCT FROM ${text}) WHERE id = ${pageId}`
    },
    async page(sub, spaceId, title, opts = {}) {
      const { id } = await createPage(db, fgaClient, app.searchDriver, { tenantId: tenant.id, spaceId, userId: sub, title, ...(opts.parentId ? { parentId: opts.parentId } : {}) })
      if (opts.published !== undefined) {
        await f.setDraft(id, opts.published)
        await publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId: id, subject: `user:${sub}`, createdBy: `user:${sub}` })
      }
      if (opts.draft !== undefined) await f.setDraft(id, opts.draft)
      return id
    },
    async close() {
      for (const t of granted) await deleteTuples(fgaClient, [t]).catch(() => {})
      await db.release()
      await app.close()
      await tenant.dispose()
      await valkey.quit()
      await admin.end()
    },
  }
  return f
}

/**
 * Mint an access token for a connected app. A token is only honoured while its connection is live,
 * so this also seeds the refresh family behind it.
 */
export const oauthToken = (f: McpFixture, sub: string, scopes: string[] = ['read', 'write']): Promise<string> =>
  mintConnectedMcpToken(f.admin, { tenantId: f.tenant.id, sub, scopes }, { ttlSeconds: 600 })

/**
 * Stands in for the collab process for one tenant: answers `wks:flushreq:*` by running `onFlush`
 * before acking, the same order as the real subscriber.
 */
export async function fakeCollabFlush(f: McpFixture, onFlush: (pageId: string) => Promise<void>): Promise<() => void> {
  const sub = new IORedis(process.env.VALKEY_URL!)
  const prefix = `wks:flushreq:t:${f.tenant.id}:p:`
  await sub.psubscribe(`${prefix}*`)
  sub.on('pmessage', (_p: string, channel: string, reqId: string) => {
    void onFlush(channel.slice(prefix.length)).then(() => f.valkey.publish(`wks:flushack:${reqId}`, '1'))
  })
  return () => sub.disconnect()
}

/**
 * Stands in for the collab process's body edits for one tenant: runs the real planner over the saved
 * draft and records each request.
 */
export async function fakeCollabEdits(
  f: McpFixture,
): Promise<{ requests: Record<string, unknown>[]; stop: () => void }> {
  const prefix = `wks:mcpedit:t:${f.tenant.id}:p:`
  const requests: Record<string, unknown>[] = []
  // Imported by URL because the collab app is outside this package's TypeScript root.
  const { parseMcpEditRequest, planBodyEdit } = (await import(/* @vite-ignore */ new URL('../../../../collab/src/mcp-edit-apply.ts', import.meta.url).href)) as {
    parseMcpEditRequest: (raw: string) => { op: unknown }
    planBodyEdit: (current: string, op: unknown) => { from: number; deleteCount: number; insert: string }
  }
  // Subscribe in the same tick as the connect: ioredis sends a later one between its connect and its ready check, which
  // then fails and takes the subscription down with it.
  const sub = new IORedis(process.env.VALKEY_URL!)
  await sub.psubscribe(`${prefix}*`)
  sub.on('pmessage', (_p: string, channel: string, raw: string) => {
    const pageId = channel.slice(prefix.length)
    const request = JSON.parse(raw) as { reqId: string }
    requests.push(request as unknown as Record<string, unknown>)
    void (async () => {
      const [row] = await f.admin<{ ydoc: Buffer | null }[]>`SELECT ydoc FROM pages WHERE id = ${pageId}`
      const before = decodeYdocContent(row!.ydoc)
      let ack: object
      try {
        const plan = planBodyEdit(before, parseMcpEditRequest(raw).op)
        const after = before.slice(0, plan.from) + plan.insert + before.slice(plan.from + plan.deleteCount)
        await f.setDraft(pageId, after)
        ack = { ok: true, before, after }
      } catch (e) { ack = { ok: false, error: (e as Error).message } }
      await f.valkey.publish(`wks:mcpeditack:${request.reqId}`, JSON.stringify(ack))
    })()
  })
  return { requests, stop: () => sub.disconnect() }
}
