import type { Sql } from 'postgres'
import type { OpenFgaClient } from '@openfga/sdk'
import { checkRelation } from '@wikistead/authz'
import type { SearchDoc } from '@wikistead/types'
import { withTenantTx } from '../db/index.js'
import { extractFrontmatterIcon } from '../page-icon.js'

// Depth of the inherited-grant walk. Matches MAX_PAGE_DEPTH so grants on any ancestor are included.
const MAX_ANCESTOR_WALK = 11

// The direct grant leaves, which cascade down the parent chain. `comment` is computed, so its grants are
// read from `comment_direct`. Every leaf here confers page view, so each must be included or members who
// can view a page would never find it in search. The public grant (`view_base@user:*`) is read separately.
const DIRECT_GRANT_RELATIONS = ['manage_direct', 'edit_direct', 'view_direct', 'comment_direct', 'delete_direct', 'share_direct', 'settings_direct', 'publish_direct']

interface PageRow { id: string; tenant_id: string; space_id: string; title: string; published_md: string | null; updated_at: Date; deleted_at: Date | null }

// Reads every tuple on the object, following continuation tokens. `fga.read` returns 50 per page, and
// viewers lost here can never be restored by the stage-2 check, which only narrows results.
async function readAllTuples(fga: OpenFgaClient, object: string, relation?: string) {
  const out: NonNullable<Awaited<ReturnType<OpenFgaClient['read']>>['tuples']> = []
  let continuationToken: string | undefined
  do {
    const res = await fga.read(
      relation ? { object, relation } : { object },
      continuationToken ? { continuationToken } : undefined,
    )
    out.push(...(res.tuples ?? []))
    continuationToken = res.continuation_token || undefined
  } while (continuationToken)
  return out
}

function categorize(
  user: string,
  viewerUsers: Set<string>,
  viewerGroups: Set<string>,
  setPublic: () => void,
) {
  if (user === 'user:*') { setPublic(); return }
  if (user.startsWith('share_link:')) return  // anonymous links excluded from viewer set
  // `tenant:T#member` is the workspace-wide rung, read by the caller as `tenantWide`.
  // It must never fall through to the `#member` arm below, which would record `tenant:T` as a GROUP.
  if (user.startsWith('tenant:')) return
  if (user.startsWith('user:')) { viewerUsers.add(user); return }
  // "group:G#member" → strip #member → viewerGroups records the group id
  if (user.includes('#member')) { viewerGroups.add(user.replace(/#member$/, '')); return }
}

// Builds a Meilisearch document: viewer sets from FGA tuples, body from the published content (the
// live draft is never indexed). Returns null if the page no longer exists, and the caller deletes instead.
// TODO: batch or cache the space/tenant tuple reads when spaces grow large.
export async function buildSearchDoc(
  pool: Sql,
  fga: OpenFgaClient,
  pageId: string,
  tenantId: string,
): Promise<SearchDoc | null> {
  const page = await (withTenantTx(tenantId, async (tx) => {
    const [r] = await tx<PageRow[]>`
      SELECT id, tenant_id, space_id, title, published_md, updated_at, deleted_at FROM pages WHERE id = ${pageId}
    `
    return r ?? null
  }) as Promise<PageRow | null>)

  // A trashed page counts as absent, so a late 'upsert' cannot re-index it after its 'delete'.
  if (!page || page.deleted_at) return null

  const viewerUsers = new Set<string>()
  const viewerGroups = new Set<string>()
  let isPublic = false
  const setPublic = () => { isPublic = true }
  let tenantWide = false

  // 1. Page-level grants. The `page#space` link is written at publish. A draft has none, so space members
  //    are not listed as viewers and drafts stay out of their search results.
  const pageTuples = await readAllTuples(fga, `page:${pageId}`)
  let linkedToSpace = false
  let parentId: string | null = null
  for (const { key } of pageTuples) {
    if (!key) continue
    if (key.relation === 'space' && key.user === `space:${page.space_id}`) { linkedToSpace = true; continue }
    if (key.relation === 'parent' && key.user?.startsWith('page:')) { parentId = key.user.slice('page:'.length); continue }
    // The public grant is the direct `view_base@user:*` tuple.
    if (key.relation === 'view_base' && key.user === 'user:*') { setPublic(); continue }
    if (!DIRECT_GRANT_RELATIONS.includes(key.relation)) continue
    categorize(key.user, viewerUsers, viewerGroups, setPublic)
  }

  // Effective privacy (own marker or a private ancestor), resolved by one FGA check so it follows the
  // model. Like the model, it cuts space inheritance below.
  const isPrivate = (await checkRelation(fga, 'user:__isprivate_probe__', 'private', { type: 'page', id: pageId })) === true
  if (isPrivate) isPublic = false // a private page is never public

  // Inherited grants: walk the parent chain collecting each ancestor's direct grants. As in the model,
  // they apply to private children but only to published pages, and the public grant does not cascade.
  let ancestor = linkedToSpace ? parentId : null
  for (let depth = 0; ancestor && depth < MAX_ANCESTOR_WALK; depth++) {
    const ancTuples = await readAllTuples(fga, `page:${ancestor}`)
    let next: string | null = null
    for (const { key } of ancTuples) {
      if (!key) continue
      if (key.relation === 'parent' && key.user?.startsWith('page:')) { next = key.user.slice('page:'.length); continue }
      if (!DIRECT_GRANT_RELATIONS.includes(key.relation)) continue
      categorize(key.user, viewerUsers, viewerGroups, () => {}) // ancestor grants never make the child public
    }
    ancestor = next
  }

  // 2. Space members and tenant admins, only for published, non-private pages (matching FGA `view`).
  if (linkedToSpace && !isPrivate) {
    const spaceTuples = await readAllTuples(fga, `space:${page.space_id}`)
    // Personal spaces exclude workspace admins in the model, so they are not listed as viewers either.
    const personalSpace = spaceTuples.some(({ key }) => key?.relation === 'personal' && key.user === 'user:*')
    for (const { key } of spaceTuples) {
      // Every space relation that confers page view. `editor` is kept for legacy member tuples (it
      // otherwise holds only share links, which categorize() skips). A missing relation would hide pages
      // from members who can view them.
      if (!key || !['manager', 'editor', 'editor_member', 'viewer', 'viewer_member', 'moderator', 'access_manager', 'deleter', 'sharer', 'settings_editor', 'publisher', 'commenter'].includes(key.relation)) continue
      // Workspace-wide access: this tenant's member userset on the three leaves the model allows.
      if (key.user === `tenant:${tenantId}#member` && ['viewer_member', 'commenter', 'editor_member'].includes(key.relation)) { tenantWide = true; continue }
      categorize(key.user, viewerUsers, viewerGroups, setPublic)
    }
    // Read only admin tuples, because the tenant object also holds one `member` tuple per member.
    const tenantTuples = personalSpace ? [] : await readAllTuples(fga, `tenant:${tenantId}`, 'admin')
    for (const { key } of tenantTuples) {
      if (!key || key.relation !== 'admin') continue
      categorize(key.user, viewerUsers, viewerGroups, setPublic)
    }
  }

  // Published body only, so it is empty until the first publish.
  const body = page.published_md ?? ''

  return {
    id: pageId,
    tenantId: page.tenant_id,
    spaceId: page.space_id,
    title: page.title,
    icon: extractFrontmatterIcon(page.published_md), // projected for result rows
    body,
    viewerUsers: [...viewerUsers],
    viewerGroups: [...viewerGroups],
    isPublic,
    tenantWide,
    updatedAt: page.updated_at.getTime(),
  }
}
