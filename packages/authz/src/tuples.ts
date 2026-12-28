import type { OpenFgaClient, TupleKey, TupleKeyWithoutCondition } from '@openfga/sdk'

export interface TupleInput {
  user: string
  relation: string
  object: string
  // Omit for permanent (non-expiring) share links.
  // Provide for time-bounded links: context must include expires_at (ISO 8601).
  condition?: {
    name: string
    context: Record<string, unknown>
  }
}

// Replace FGA validation errors with a domain error code. FGA's message names model relations and
// object ids, and Fastify would forward it as the response. The original is kept as `cause` for logs.
//
// Callers must use `isAlreadyConverged` and never match FGA's message text themselves.
function asDomainError(err: unknown, op: 'write' | 'delete'): unknown {
  const status = (err as { statusCode?: number })?.statusCode
  if (status !== 400) return err // transport and auth failures pass through unchanged
  const raw = String((err as Error)?.message ?? '')
  return Object.assign(new Error(`the permission store refused this ${op}`), {
    statusCode: 500, // a rejected tuple set is a server bug
    code: 'authz_write_refused',
    // Deleting a missing tuple or writing an existing one means the store is already in the requested
    // state, and idempotent callers treat that as success. Both FGA wordings ("does not exist" and
    // "did not exist") are matched in case one of them changes.
    alreadyConverged: /do(es)? not exist|did not exist|already exist/i.test(raw),
    cause: err,
  })
}

/** Did a tuple write fail only because the store was already in the requested state? */
export function isAlreadyConverged(err: unknown): boolean {
  return (err as { alreadyConverged?: boolean })?.alreadyConverged === true
}

export async function writeTuples(fga: OpenFgaClient, tuples: TupleInput[]): Promise<void> {
  const writes: TupleKey[] = tuples.map((t) => ({
    user: t.user,
    relation: t.relation,
    object: t.object,
    ...(t.condition ? { condition: t.condition } : {}),
  }))
  try {
    await fga.write({ writes })
  } catch (err) {
    throw asDomainError(err, 'write')
  }
}

export async function deleteTuples(
  fga: OpenFgaClient,
  tuples: Pick<TupleInput, 'user' | 'relation' | 'object'>[],
): Promise<void> {
  const deletes: TupleKeyWithoutCondition[] = tuples.map((t) => ({
    user: t.user,
    relation: t.relation,
    object: t.object,
  }))
  try {
    await fga.write({ deletes })
  } catch (err) {
    throw asDomainError(err, 'delete')
  }
}

type PlainTuple = Pick<TupleInput, 'user' | 'relation' | 'object'>

/**
 * Remove and add tuples in one write, so no reader sees the state between. A refusal is never "already
 * converged": one tuple that was in place already means none of the others were applied.
 */
export async function replaceTuples(fga: OpenFgaClient, change: { deletes: PlainTuple[]; writes: PlainTuple[] }): Promise<void> {
  const { deletes, writes } = change
  if (deletes.length + writes.length === 0) return
  try {
    await fga.write({ ...(writes.length ? { writes } : {}), ...(deletes.length ? { deletes } : {}) })
  } catch (err) {
    const refused = asDomainError(err, 'write')
    throw refused === err ? err : Object.assign(refused as Error, { alreadyConverged: false })
  }
}

// Every tuple on one object. OpenFGA's Read returns one page (default 50), so any read that feeds
// a decision must follow continuation tokens like this.
export async function readObjectTuples(
  fga: OpenFgaClient,
  object: string,
): Promise<{ user: string; relation: string; object: string }[]> {
  const out: { user: string; relation: string; object: string }[] = []
  let continuationToken: string | undefined
  do {
    const res = await fga.read({ object }, { ...(continuationToken ? { continuationToken } : {}) })
    for (const t of res.tuples ?? []) {
      const k = t.key
      if (k?.user && k.relation && k.object) out.push({ user: k.user, relation: k.relation, object: k.object })
    }
    continuationToken = res.continuation_token || undefined
  } while (continuationToken)
  return out
}

/**
 * One page of an object's tuples, with a cursor for the next page.
 *
 * Callers usually filter by relation afterwards, so a page can contain no matching rows while more
 * exist. Loop on `nextCursor`, because an empty page does not mean the end.
 */
export async function readObjectTuplesPage(
  fga: OpenFgaClient,
  object: string,
  opts: { cursor?: string; pageSize?: number } = {},
): Promise<{ tuples: { user: string; relation: string; object: string }[]; nextCursor: string | null }> {
  // Explicit page size, so the bound does not depend on server config and tests can exercise paging.
  const res = await fga.read({ object }, {
    ...(opts.cursor ? { continuationToken: opts.cursor } : {}),
    ...(opts.pageSize ? { pageSize: opts.pageSize } : {}),
  })
  const tuples: { user: string; relation: string; object: string }[] = []
  for (const t of res.tuples ?? []) {
    const k = t.key
    if (k?.user && k.relation && k.object) tuples.push({ user: k.user, relation: k.relation, object: k.object })
  }
  return { tuples, nextCursor: res.continuation_token || null }
}

// OpenFGA rejects writes above max_tuples_per_write (default 100).
export const FGA_WRITE_CHUNK = 100

// Delete every tuple on an object, including share links. Used when a space or page is deleted.
export async function deleteObjectTuples(fga: OpenFgaClient, object: string): Promise<void> {
  const keys: TupleKeyWithoutCondition[] = await readObjectTuples(fga, object)
  for (let i = 0; i < keys.length; i += FGA_WRITE_CHUNK) {
    // Concurrent deletes of the same object can race. Translate the error like the helpers above.
    try {
      await fga.write({ deletes: keys.slice(i, i + FGA_WRITE_CHUNK) })
    } catch (err) {
      throw asDomainError(err, 'delete')
    }
  }
}

// Every tuple a user holds on objects of one type (`page:` / `space:`), for the member-removal sweep.
// The store is shared across tenants: callers must filter the results to their own tenant.
export async function readUserTuplesByType(
  fga: OpenFgaClient,
  user: string,
  typePrefix: `${string}:`,
  /**
   * Filter by relation in the store. Reading `user:*` without it can return tens of thousands of
   * tuples for published pages.
   */
  relation?: string,
): Promise<{ user: string; relation: string; object: string }[]> {
  const out: { user: string; relation: string; object: string }[] = []
  let continuationToken: string | undefined
  do {
    const res = await fga.read(
      { user, object: typePrefix, ...(relation ? { relation } : {}) },
      { ...(continuationToken ? { continuationToken } : {}) },
    )
    for (const t of res.tuples ?? []) {
      const k = t.key
      if (k?.user && k.relation && k.object) out.push({ user: k.user, relation: k.relation, object: k.object })
    }
    continuationToken = res.continuation_token || undefined
  } while (continuationToken)
  return out
}
