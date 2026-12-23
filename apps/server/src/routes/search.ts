import { markDeprecated } from '../api-case.js'
import type { FastifyInstance } from 'fastify'
import { filterAuthorized, fgaClient } from '@wikistead/authz'
import { fillAuthorizedPage, SEARCH_CANDIDATE_LIMIT, SEARCH_PAGE_SIZE } from '../search/paginate.js'
import { encodeCursor, decodeCursor, type CursorScope } from '../search/cursor.js'
import { guestSearchRateAllowed } from '../abuse-rate.js'
import { tooManyRequests } from '../problem.js'
import { embedQueryOrSkip } from '../embeddings/query.js'

// Space ids are UUIDs in production, but seeded and fixture spaces have readable ids such as
// `demo_space`. This charset allows both while rejecting quotes, backslashes and spaces. The
// driver's escaping is the real defense, and this is an outer layer.
const SPACE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/

// The body is `{ results, nextCursor }`. The two cursor headers below are deprecated duplicates,
// marked with RFC 9745 `Deprecation` and RFC 8594 `Sunset`.
const SEARCH_EMPTY = { results: [], nextCursor: null }
const markPagingHeadersDeprecated = markDeprecated

export async function searchPlugin(app: FastifyInstance) {
  // GET /search?q=...&spaceId=...&cursor=...
  //
  // Two stages: a Meilisearch filter on denormalized viewer fields (fast, may lag FGA changes),
  // then filterAuthorized() on the candidates (authoritative). A hit is shown only when both pass.
  // Candidates are scanned in ranked windows under a bounded budget, so authorized hits past the
  // first window remain reachable through `cursor`.
  //
  // Space share-link guests can search too. Their search is limited to the link's space, checked
  // as the share_link principal, and has-more is derived only from authorized hits so the density
  // of hidden pages does not leak. A page-scoped link gets an empty result.
  app.get<{ Querystring: { q?: string; spaceId?: string; cursor?: string } }>(
    '/search',
    { config: { guest: 'view' } },
    async (req, reply) => {
      const q = req.query.q?.trim() ?? ''
      if (!q) return SEARCH_EMPTY

      const guest = req.guest
      if (guest) {
        // A guest may only search the space their link grants. Other links get the same empty
        // shape as a query with no matches.
        if (guest.resource.type !== 'space') return SEARCH_EMPTY
        const spaceId = guest.resource.id // the client-supplied spaceId is ignored, never trusted

        // Per-link and per-session buckets, keyed on the pseudonymous session id (the IP is
        // not used). The 429 reveals nothing about the query or tenant.
        const okRate = await guestSearchRateAllowed(app.valkey, req.db, { tenantId: req.tenant.id, shareLinkId: guest.shareLinkId, anonId: guest.anonId })
        if (!okRate) return tooManyRequests(reply, { code: 'search_rate', retryAfterS: 60, detail: 'rate limit exceeded', extras: { reason: 'search_rate' } })

        // The cursor is bound to the share_link principal, so a member or another link cannot
        // replay it.
        const scope: CursorScope = { tenantId: req.tenant.id, principal: `share_link:${guest.shareLinkId}`, q, spaceId }
        const startOffset = decodeCursor(req.query.cursor, scope)
        // Time-bounded links carry a non_expired condition that needs the current time. Without
        // it the check fails closed and every timed link would return nothing.
        const context = { current_time: new Date().toISOString() }

        const { results, nextCursor } = await fillAuthorizedPage(
          (offset, limit) => app.searchDriver.search({
            // Stage 1 has no share_link viewer terms, so it is only scoped to the link's space.
            // Stage 2 enforces access.
            tenantId: req.tenant.id, userId: '', groups: [], q, spaceId, offset, limit, omitViewerFilter: true,
          }),
          // Stage 2, authoritative. Private/trashed markers cover share_link:*, drafts have no
          // page#space edge, other spaces are never candidates, and a revoked link fails at once.
          (ids) => filterAuthorized(fgaClient, `share_link:${guest.shareLinkId}`, 'view', ids, context),
          { startOffset, windowSize: SEARCH_CANDIDATE_LIMIT },
        )

        // has-more comes only from the authorized count: signalling on a full candidate window
        // would leak the density of pages the guest cannot see. The cursor still resumes the scan.
        const token = nextCursor != null ? encodeCursor(nextCursor, scope) : null
        markPagingHeadersDeprecated(reply)
        reply.header('X-Search-Has-More', String(results.length >= SEARCH_PAGE_SIZE))
        if (token != null) reply.header('X-Search-Cursor', token)
        return { results, nextCursor: token }
      }

      // ── Member path ──────────────────────────────────────────────────────────
      // A spaceId outside the id charset (including a non-string from a repeated param) gets the
      // same empty result as a no-match query, with no error to tell a probe it was inspected.
      const rawSpaceId: unknown = req.query.spaceId
      if (rawSpaceId !== undefined && rawSpaceId !== '' && !(typeof rawSpaceId === 'string' && SPACE_ID_RE.test(rawSpaceId))) return SEARCH_EMPTY
      const spaceId = typeof rawSpaceId === 'string' && rawSpaceId !== '' ? rawSpaceId : undefined

      // Resume offset from an opaque cursor, HMAC-bound to tenant, principal and query. Any
      // decode failure restarts at 0. Stage 2 still filters every window, so a forged offset can
      // only reposition the scan.
      const scope: CursorScope = { tenantId: req.tenant.id, principal: req.user.sub, q, spaceId }
      const startOffset = decodeCursor(req.query.cursor, scope)

      // Hybrid (keyword + semantic) search for members when an embedder is configured. The query
      // vector only reorders and widens candidates, and both stages still apply. A missing or slow
      // embedder falls back to keyword-only. Guests are always keyword-only.
      const vector = await embedQueryOrSkip(q)
      const { results, nextCursor } = await fillAuthorizedPage(
        (offset, limit) => app.searchDriver.search({
          tenantId: req.tenant.id, userId: req.user.sub, groups: req.user.groups, q, spaceId, offset, limit,
          tenantMember: true, // the member path (the guest branch above returned already)
          ...(vector ? { vector } : {}),
        }),
        (ids) => filterAuthorized(fgaClient, `user:${req.user.sub}`, 'view', ids), // stage-2: authoritative
        { startOffset, windowSize: SEARCH_CANDIDATE_LIMIT },
      )

      // has-more reflects the scan budget (never the authorized count), and the cursor is opaque,
      // so neither reveals whether authorized hits exist.
      const token = nextCursor != null ? encodeCursor(nextCursor, scope) : null
      markPagingHeadersDeprecated(reply)
      reply.header('X-Search-Has-More', String(nextCursor != null))
      if (token != null) reply.header('X-Search-Cursor', token)
      return { results, nextCursor: token }
    },
  )
}
