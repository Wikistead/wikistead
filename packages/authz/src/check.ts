import type { OpenFgaClient } from '@openfga/sdk'
import type { Capability, ResourceRef } from '@wikistead/types'
import { authzScopeForCheck } from './scope.js'
import { restrictionAllows } from './restriction.js'
import { reportAuthzDegradation } from './degradation.js'
import { getAuthzHooks } from '@wikistead/hooks'
import { fgaModelId } from './client.js'

export interface CheckContext {
  // ISO 8601 timestamp evaluated against the non_expired condition on share_link tuples.
  current_time?: string
  [key: string]: unknown
}

// Capability → FGA relation, per resource type. Page relations match the
// capability names, and space relations use the model's viewer/editor/manager names.
const RELATION: Record<ResourceRef['type'], Partial<Record<Capability, string>>> = {
  page: {
    view:     'view',
    comment:  'comment',
    edit:     'edit',
    manage:   'manage',
    moderate: 'moderate', // the moderation verb (freeze/revert/patrol, plus edit via the bypass)
    // The split verbs: delete/share/settings are admin-class and publish is edit-class.
    delete:   'delete',
    share:    'share',
    settings: 'settings',
    publish:  'publish',
    // Derived page-only check verbs (never written): trash = delete or edit_live,
    // link_share = share or edit.
    trash:     'trash',
    linkShare: 'link_share',
  },
  space: {
    view:     'viewer',
    edit:     'editor',
    manage:   'manager',
    moderate: 'moderator', // a space-level moderator appointment
    // Space-scoped capability assignment targets (cascade to pages, private-guarded there).
    delete:   'deleter',
    share:    'sharer',
    settings: 'settings_editor',
    publish:  'publisher',
    // Comment is a space capability (space#commenter), inherited by pages via
    // comment_from_space (private-guarded).
    comment:  'commenter',
    // Manages the member roster only. Every manager also passes this check.
    manageAccess: 'access_manager',
  },
}

function resolveRelation(capability: Capability, resource: ResourceRef): string {
  const rel = RELATION[resource.type]?.[capability]
  if (!rel) {
    throw new Error(`no FGA relation for capability "${capability}" on type "${resource.type}"`)
  }
  return rel
}

// Capability check for a page or space. Registered hooks run around the FGA call:
// beforeCheck may short-circuit it, afterCheck may override the result.
// Only check() and filterAuthorized() consult the hooks. The other primitives
// deliberately do not (see authz-hooks.ts and authz-hook-scope.test.ts).
export async function check(
  fga: OpenFgaClient,
  user: string,
  capability: Capability,
  resource: ResourceRef,
  context?: CheckContext,
): Promise<boolean> {
  // Throws when the process declared requireAuthzScope() and no scope is active.
  authzScopeForCheck()
  // The restriction is ANDed with the FGA answer. It is checked first because it is cheaper.
  if (!(await restrictionAllows(resource))) return false
  const hooks = getAuthzHooks()
  const relation = resolveRelation(capability, resource)
  const ctx = { user, relation, resource, tenantId: '' }  // tenantId enriched by caller if needed

  const before = await hooks.beforeCheck?.(ctx)
  if (before !== undefined) return before

  const { allowed } = await fga.check({
    user,
    relation,
    object: `${resource.type}:${resource.id}`,
    ...(context ? { context } : {}),
  })
  const fgaResult = Boolean(allowed)

  const after = await hooks.afterCheck?.(ctx, fgaResult)
  return after ?? fgaResult
}

// Check a raw relation, bypassing the capability mapping. Prefer check() for
// application authorization. Registered hooks never see this call, so a hook can
// use it for its own reads without re-entering itself.
export async function checkRelation(
  fga: OpenFgaClient,
  user: string,
  relation: string,
  resource: ResourceRef,
  context?: CheckContext,
): Promise<boolean> {
  // Same restriction as check(): the page tree, space roster and public listing go through here.
  if (!(await restrictionAllows(resource))) return false
  const { allowed } = await fga.check({
    user,
    relation,
    object: `${resource.type}:${resource.id}`,
    ...(context ? { context } : {}),
  })
  return Boolean(allowed)
}

// Raw batchCheck of one relation, without hooks or retries. Ids with no entry or an
// item error are left out of the map, so the caller's strict === reads never settle them.
async function cheapVerdicts(
  fga: OpenFgaClient,
  user: string,
  ids: string[],
  relation: string,
  resourceType: ResourceRef['type'],
  context?: CheckContext,
  // Checked before each chunk so an abandoned request stops issuing round trips.
  signal?: AbortSignal,
): Promise<Map<string, boolean>> {
  const verdicts = new Map<string, boolean>()
  for (let i = 0; i < ids.length; i += BATCH_CHECK_MAX) {
    if (signal?.aborted) throw Object.assign(new Error('filterAuthorized aborted: requester gone'), { name: 'AbortError' })
    const batch = ids.slice(i, i + BATCH_CHECK_MAX)
    const byCorr = new Map(batch.map((id, j) => [String(j), id]))
    const { result } = await fga.batchCheck({
      checks: batch.map((id, j) => ({
        user,
        relation,
        object: `${resourceType}:${id}`,
        correlationId: String(j),
        ...(context ? { context } : {}),
      })),
    }, { authorizationModelId: fgaModelId() })
    for (const r of result) {
      const id = byCorr.get(r.correlationId)
      if (id === undefined || r.error) continue
      verdicts.set(id, Boolean(r.allowed))
    }
  }
  return verdicts
}

// Filter ids to the subset the user holds `capability` on, using one server-side
// /batch-check round trip per 50 ids. Used by search, the page tree and the space list.
//
// Every id still passes through the registered beforeCheck/afterCheck hooks.
//
// An item error denies that id only, so a saturated store shows fewer items. A transport
// error propagates: turning it into deny-all would return an empty list that looks genuine.
export async function filterAuthorized(
  fga: OpenFgaClient,
  user: string,
  capability: Capability,
  ids: string[],
  // FGA context such as current_time. Required when `user` is a share_link with an expiry condition.
  context?: CheckContext,
  // The type of the ids. listSpaces passes 'space'.
  resourceType: ResourceRef['type'] = 'page',
  // Batches in flight at once. One by default so a large request cannot monopolise the store.
  // Callers with large, non-gating sets (e.g. the title dictionary) may raise it. Capped at 8.
  concurrency = 1,
  // Aborts between batch waves once the requester has gone, so its remaining waves do not
  // starve other requests. An abort throws and never allows or denies an id.
  signal?: AbortSignal,
): Promise<Set<string>> {
  const hooks = getAuthzHooks()
  const relation = resolveRelation(capability, { type: resourceType, id: '' })
  const out = new Set<string>()

  // 1. beforeCheck per id. Ids a hook settles never enter the batch.
  let toBatch: string[] = []
  for (const id of ids) {
    // The restriction runs before the hooks and the batch, so ids outside it are never sent to FGA
    // or to a hook.
    if (!(await restrictionAllows({ type: resourceType, id }))) continue
    if (hooks.beforeCheck) {
      const before = await hooks.beforeCheck({ user, relation, resource: { type: resourceType, id }, tenantId: '' })
      if (before !== undefined) { if (before) out.add(id); continue }
    }
    toBatch.push(id)
  }

  // 1b. page#view only: the model guarantees `view_base ∧ ¬restricted ∧ ¬trashed ⟹ view`, so ids
  //     where those three cheap relations agree are allowed without the full `view` check.
  if (capability === 'view' && resourceType === 'page' && toBatch.length > 0) {
    if (signal?.aborted) throw Object.assign(new Error('filterAuthorized aborted: requester gone'), { name: 'AbortError' })
    const stillUnsettled: string[] = []
    // Sequential: running these concurrently would triple the load on the store per caller.
    const viewBase = await cheapVerdicts(fga, user, toBatch, 'view_base', resourceType, context, signal)
    const restricted = await cheapVerdicts(fga, user, toBatch, 'restricted', resourceType, context, signal)
    const trashed = await cheapVerdicts(fga, user, toBatch, 'trashed', resourceType, context, signal)
    for (const id of toBatch) {
      // Only an explicit true/false/false settles an id. Anything else falls through to `view`.
      if (viewBase.get(id) === true && restricted.get(id) === false && trashed.get(id) === false) {
        // Run the derived allow through afterCheck as a `view` verdict, so a registered hook can still
        // deny it. Hooks never see the three helper relations.
        const final = hooks.afterCheck
          ? (await hooks.afterCheck({ user, relation, resource: { type: resourceType, id }, tenantId: '' }, true) ?? true)
          : true
        if (final) out.add(id)
      } else {
        stillUnsettled.push(id)
      }
    }
    toBatch = stillUnsettled
  }

  // 2. Server-side BatchCheck in chunks of 50, `lanes` chunks at a time.
  const chunks: string[][] = []
  for (let i = 0; i < toBatch.length; i += BATCH_CHECK_MAX) chunks.push(toBatch.slice(i, i + BATCH_CHECK_MAX))
  const lanes = Math.max(1, Math.min(Math.trunc(concurrency), 8))
  // One round trip. Verdicts are written to `out` and the ids that got no verdict are returned.
  const askStore = async (batch: string[]): Promise<{ unanswered: string[]; firstError: string }> => {
    // Index-based correlation ids: page ids may not satisfy correlation_id's charset/length rules.
    const byCorr = new Map(batch.map((id, j) => [String(j), id]))
    const { result } = await fga.batchCheck({
      checks: batch.map((id, j) => ({
        user,
        relation,
        object: `${resourceType}:${id}`,
        correlationId: String(j),
        ...(context ? { context } : {}),
      })),
    }, { authorizationModelId: fgaModelId() })
    // Fail closed: an id with no entry is never added to `out`. "Unanswered" is computed as the
    // ids without a verdict instead of counting errored entries, because the response can also
    // simply omit entries.
    const answered = new Set<string>()
    let firstError = ''
    for (const r of result) {
      const id = byCorr.get(r.correlationId)
      if (id === undefined) continue
      // Item error: deny that id without consulting afterCheck, and keep it for the degradation report.
      if (r.error) {
        if (!firstError) firstError = JSON.stringify(r.error)
        continue
      }
      answered.add(id)
      const fgaAllowed = Boolean(r.allowed)
      const final = hooks.afterCheck
        ? (await hooks.afterCheck({ user, relation, resource: { type: resourceType, id }, tenantId: '' }, fgaAllowed) ?? fgaAllowed)
        : fgaAllowed
      if (final) out.add(id)
    }
    return { unanswered: batch.filter((id) => !answered.has(id)), firstError }
  }

  const runChunk = async (chunk: string[]) => {
    const first = await askStore(chunk)
    let { unanswered, firstError } = first
    let recovered = 0

    // Retry unanswered ids once in narrower batches. The store's three-second deadline covers the
    // whole batch, and on a CPU-starved store fifty checks can miss it where ten at a time succeed.
    // Only ids without a verdict are retried, so afterCheck never runs twice for an id.
    if (unanswered.length > 0) {
      if (signal?.aborted) throw Object.assign(new Error('filterAuthorized aborted: requester gone'), { name: 'AbortError' })
      const stillSilent: string[] = []
      for (let i = 0; i < unanswered.length; i += BATCH_RETRY_WIDTH) {
        // Sequential: the store is already struggling.
        const again = await askStore(unanswered.slice(i, i + BATCH_RETRY_WIDTH))
        stillSilent.push(...again.unanswered)
        if (again.firstError) firstError = again.firstError
      }
      recovered = unanswered.length - stillSilent.length
      unanswered = stillSilent
    }

    // Missing entries carry no error text of their own, so give the log a reason anyway.
    if (unanswered.length > 0 && !firstError) firstError = '{"message":"the response carried no entry for these ids"}'

    // Reported after the verdicts are final, so the reporter cannot affect them. Chunks fully
    // recovered by the retry are reported too (unanswered: 0), since the store still missed its deadline.
    if (unanswered.length > 0 || recovered > 0) {
      reportAuthzDegradation({ relation, resourceType, candidates: chunk.length, unanswered: unanswered.length, recovered, firstError })
    }

    // A chunk where every id went unanswered is a store failure. Treating it
    // as deny-all would show an empty list, so throw and let the caller's error path handle it.
    //
    // The message names OpenFGA so app.ts's error handler recognises it, replies with
    // `authz_store_error` and only logs the text. The count and relation name are internal (the count
    // includes private pages) and must not reach a response body.
    if (chunk.length > 0 && unanswered.length === chunk.length) {
      throw new Error(
        `openfga answered none of ${chunk.length} checks in a batch ` +
        `(${relation} on ${resourceType}) — refusing to report that as "denied"`)
    }
  }
  for (let i = 0; i < chunks.length; i += lanes) {
    if (signal?.aborted) throw Object.assign(new Error('filterAuthorized aborted: requester gone'), { name: 'AbortError' })
    await Promise.all(chunks.slice(i, i + lanes).map(runChunk))
  }
  return out
}
// The server's default maxChecksPerBatchCheck. One `/batch-check` round-trip per chunk.
const BATCH_CHECK_MAX = 50
// Retry width for unanswered ids. On a starved store a page#view check can take ~100 ms, so ten
// fit comfortably in the three-second deadline where fifty do not.
const BATCH_RETRY_WIDTH = 10

export interface MemberAccess {
  readOnly: boolean
}

// Edit and view in one round trip, for collab's connection handshake:
// edit → { readOnly: false }, view only → { readOnly: true }, neither → null.
// Registered hooks do not run here. A deny that must reach collab belongs in the model.
//
// onItemError: 'deny' (default) treats an errored item as not allowed. 'throw' lets
// collab's re-authorization of an open connection retry instead of closing it.
export async function checkMemberAccess(
  fga: OpenFgaClient,
  userId: string,
  resource: ResourceRef,
  opts: { onItemError?: 'deny' | 'throw' } = {},
): Promise<MemberAccess | null> {
  const object = `${resource.type}:${resource.id}`
  const user = `user:${userId}`
  const { result } = await fga.batchCheck({
    checks: [
      { user, relation: 'edit', object, correlationId: 'edit' },
      { user, relation: 'view', object, correlationId: 'view' },
    ],
  }, { authorizationModelId: fgaModelId() })
  if (opts.onItemError === 'throw') {
    for (const relation of ['edit', 'view']) {
      const item = result.find((r) => r.request.relation === relation)
      if (!item || item.error || typeof item.allowed !== 'boolean') {
        throw new Error(`checkMemberAccess: no answer for ${relation} (item error)`)
      }
    }
  }
  const canEdit = result.find((r) => r.request.relation === 'edit')?.allowed ?? false
  const canView = result.find((r) => r.request.relation === 'view')?.allowed ?? false
  if (canEdit) return { readOnly: false }
  if (canView) return { readOnly: true }
  return null
}
