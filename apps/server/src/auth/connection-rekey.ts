// Connection re-key: an admin declares that a new connection supersedes an old one, so members minted
// as `wc<oldid8>_<x>` are not orphaned when the connection is recreated. Writes `member_identities` links
// so the new connection's logins resolve to the existing members. `members.sub` is never rewritten.
import type { TenantDb } from '../db/index.js'
import { auditIfEntitled } from '../audit/sink.js'

export interface RekeyConnectionRow {
  id: string
  issuer: string
  client_id: string
  subject_prefix: string | null
}

/**
 * Which connection pairs may supersede one another: same issuer and same client_id. OIDC does not
 * guarantee stable subs across clients (pairwise identifiers differ per relying party).
 */
export function supersessionMismatch(newConn: RekeyConnectionRow, oldConn: RekeyConnectionRow): 'issuer_mismatch' | 'client_id_mismatch' | null {
  if (newConn.issuer !== oldConn.issuer) return 'issuer_mismatch'
  if (newConn.client_id !== oldConn.client_id) return 'client_id_mismatch'
  return null
}

function rekeyError(code: string, message: string, extra?: Record<string, unknown>): Error {
  return Object.assign(new Error(message), { statusCode: 409, code, ...extra })
}

async function readPair(sql: TenantDb['sql'], newConnectionId: string, oldConnectionId: string) {
  const rows = await sql<RekeyConnectionRow[]>`
    SELECT id, issuer, client_id, subject_prefix FROM tenant_oidc WHERE id IN (${newConnectionId}, ${oldConnectionId})`
  const newConn = rows.find((r) => r.id === newConnectionId) ?? null
  const oldConn = rows.find((r) => r.id === oldConnectionId) ?? null
  return { newConn, oldConn }
}

function assertDeclarable(newConn: RekeyConnectionRow | null, oldConn: RekeyConnectionRow | null): asserts newConn is RekeyConnectionRow {
  if (!newConn || !oldConn) throw Object.assign(new Error('connection not found'), { statusCode: 404 })
  // Legacy connections have no subject_prefix, so there are no prefixed subs to re-key.
  if (oldConn.subject_prefix == null) throw rekeyError('no_subject_prefix', 'the retiring connection mints unprefixed subjects and cannot be re-keyed')
  if (newConn.subject_prefix == null) throw rekeyError('no_subject_prefix', 'the replacement connection mints unprefixed subjects and cannot receive a re-key')
  const mismatch = supersessionMismatch(newConn, oldConn)
  if (mismatch === 'issuer_mismatch') throw rekeyError('issuer_mismatch', 'the two connections do not share an issuer — this is not the same directory reconnected')
  if (mismatch === 'client_id_mismatch') throw rekeyError('client_id_mismatch', 'the two connections do not share a client id — subjects are not guaranteed comparable across OAuth clients')
}

export interface RekeyCollision { oldSub: string; otherSub: string }

export class SupersessionCollisionError extends Error {
  readonly statusCode = 409
  readonly code = 'supersession_collision'
  readonly collisions: RekeyCollision[]
  constructor(collisions: RekeyCollision[]) {
    super('the replacement connection has already seated a different member at one of the subjects this re-key would claim')
    this.collisions = collisions
  }
}

export interface ApplySupersessionResult { linksWritten: number }

/**
 * Checks the pair, then re-checks it inside the transaction against a fresh read, since the rows can
 * change in between. `opts.beforeApply` is a test-only hook for simulating such a change.
 */
export async function applyConnectionSupersession(
  db: TenantDb,
  tenant: { id: string; plan: string },
  actorSub: string,
  newConnectionId: string,
  oldConnectionId: string,
  opts?: { beforeApply?: () => Promise<void> },
): Promise<ApplySupersessionResult> {
  const declared = await readPair(db.sql, newConnectionId, oldConnectionId)
  assertDeclarable(declared.newConn, declared.oldConn)

  if (opts?.beforeApply) await opts.beforeApply()

  return db.tx(async (tx) => {
    const applied = await readPair(tx, newConnectionId, oldConnectionId)
    assertDeclarable(applied.newConn, applied.oldConn)
    const oldConn = applied.oldConn!
    const newConn = applied.newConn

    const carriers = await tx<{ sub: string }[]>`
      SELECT sub FROM members WHERE tenant_id = ${tenant.id} AND sub LIKE ${oldConn.subject_prefix! + '%'}`

    // Check every link for collisions before inserting any, so a collision writes nothing.
    const collisions: RekeyCollision[] = []
    const externalSubjects = carriers.map((c) => ({ oldSub: c.sub, x: c.sub.slice(oldConn.subject_prefix!.length) }))
    for (const { oldSub, x } of externalSubjects) {
      const [linked] = await tx<{ member_sub: string }[]>`
        SELECT member_sub FROM member_identities
        WHERE tenant_id = ${tenant.id} AND connection_id = ${newConnectionId} AND external_subject = ${x}`
      if (linked && linked.member_sub !== oldSub) { collisions.push({ oldSub, otherSub: linked.member_sub }); continue }
      const [seated] = await tx<{ sub: string }[]>`
        SELECT sub FROM members WHERE tenant_id = ${tenant.id} AND sub = ${newConn.subject_prefix! + x}`
      if (seated && seated.sub !== oldSub) collisions.push({ oldSub, otherSub: seated.sub })
    }
    if (collisions.length > 0) throw new SupersessionCollisionError(collisions)

    let written = 0
    for (const { oldSub, x } of externalSubjects) {
      const res = await tx`
        INSERT INTO member_identities (tenant_id, connection_id, external_subject, member_sub)
        VALUES (${tenant.id}, ${newConnectionId}, ${x}, ${oldSub})
        ON CONFLICT (tenant_id, connection_id, external_subject) DO NOTHING`
      if (res.count > 0) written++
    }

    // Always audited, including when zero links were written.
    await auditIfEntitled(tx, tenant, {
      actor: `user:${actorSub}`,
      action: 'connection.superseded',
      target: `connection:${newConnectionId}<-${oldConnectionId} links:${written}`,
    })

    return { linksWritten: written }
  })
}
