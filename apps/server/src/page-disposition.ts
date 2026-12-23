// Page-level delivery decision shared by webhooks and email. Events about private or draft pages are
// not delivered, since the 404s elsewhere hide that those pages exist.
//   'suppress'  the page is private: never deliver.
//   'deliver'   the page has a `page#space` tuple and is not private.
//   'not-ready' neither: a draft, or a publish whose page#space tuple (written after commit) is
//                 not there yet. Webhooks retry, and mention email treats it as suppress.
// Non-page events always deliver. Any FGA error suppresses.
import type { OpenFgaClient } from '@openfga/sdk'
import { readObjectTuples } from '@wikistead/authz'

export type EventDisposition = 'suppress' | 'deliver' | 'not-ready'

// Placeholder subjects for checking `private`, which is granted to `[user:*, share_link:*]`. A
// wildcard only matches its own type, and older private pages may hold only the share_link half,
// so both are checked. Same idiom as `MOVE_PRIVATE_PROBE` in routes/pages.ts.
const PRIVATE_PROBES = ['user:__disposition_private_probe__', 'share_link:__disposition_private_probe__']

export async function pageEventDisposition(fga: OpenFgaClient, payload: Record<string, unknown>): Promise<EventDisposition> {
  const pageId = typeof payload.pageId === 'string' ? payload.pageId : (payload.resource as { type?: string; id?: string } | undefined)?.id
  if (!pageId) return 'deliver' // not a page event → no instance-level exclusion
  try {
    // Paginated: a single read returns 50 tuples, and a truncated list could miss the `private` marker.
    const rel = await readObjectTuples(fga, `page:${pageId}`)
    const linked = rel.some((k) => k.relation === 'space') // page#space → published/space-linked (not a draft)
    // Any direct `private` tuple suppresses, whatever its subject type. This also saves the checks below.
    const priv = rel.some((k) => k.relation === 'private')
    if (priv) return 'suppress'
    // `private` is also inherited from the parent, which the tuple read cannot see, so check it.
    //
    // Use the raw client. `checkRelation` ANDs the ambient scope restriction and can
    // answer `false`, which here would mean "not private" and deliver. A throw suppresses below.
    const answers = await Promise.all(
      PRIVATE_PROBES.map((user) => fga.check({ user, relation: 'private', object: `page:${pageId}` })),
    )
    // `!== false`: the field is optional, and a missing answer must not read as "not private".
    if (answers.some((a) => a.allowed !== false)) return 'suppress'
    return linked ? 'deliver' : 'not-ready'
  } catch { return 'suppress' } // fail closed
}
