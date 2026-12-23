import { check, type CheckContext } from '@wikistead/authz'
import type { OpenFgaClient } from '@openfga/sdk'

// Page-view check that every embedded resource (attachment, embed, PlantUML render, transclusion) goes
// through: the principal (`user:<sub>` or `share_link:<id>`) needs `view` on the resource's own page.
// Raw resolution does no auth, so callers must pass this first. Macros never authorize themselves.
// `context` carries a guest's time so an expired or revoked share link is denied.
//
// Denial throws the same 404 'not found' as a genuinely missing resource, so the check does not reveal
// whether the resource exists. Edit/manage APIs keep their own 403 checks.
export async function assertPageViewable(
  fga: OpenFgaClient,
  principal: string,
  pageId: string,
  context?: CheckContext,
): Promise<void> {
  const canView = await check(fga, principal, 'view', { type: 'page', id: pageId }, context)
  if (!canView) throw Object.assign(new Error('not found'), { statusCode: 404 })
}

// Boolean form for embeds that render a placeholder instead of throwing.
export async function canViewPage(
  fga: OpenFgaClient,
  principal: string,
  pageId: string,
  context?: CheckContext,
): Promise<boolean> {
  return (await check(fga, principal, 'view', { type: 'page', id: pageId }, context)) === true
}
