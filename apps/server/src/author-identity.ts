import type { TenantDb } from './db/index.js'

// Resolve author subs to display identities for a view-filtered response. Unlike /members/identities,
// the subs here come from the server, so the full display name is returned (never an email).
//
// - Call with the request's RLS-scoped handle so cross-tenant or deleted subs resolve to absent.
// - Apply only to results that already passed the view filter.
// - Guest and anonymous subs are dropped.
export interface AuthorIdentity {
  readonly displayName: string | null
  readonly hasAvatar: boolean
}

export async function resolveAuthorIdentities(
  db: TenantDb,
  subs: readonly string[],
): Promise<Map<string, AuthorIdentity>> {
  const uniq = [...new Set(subs.filter((s) => s && !s.startsWith('guest:') && !s.startsWith('anon:')))]
  const out = new Map<string, AuthorIdentity>()
  if (uniq.length === 0) return out
  const rows = await db.sql<
    { sub: string; display_name: string | null; display_name_override: string | null; avatar_image_key: string | null }[]
  >`SELECT sub, display_name, display_name_override, avatar_image_key FROM members WHERE sub = ANY(${uniq})`
  for (const r of rows) {
    out.set(r.sub, { displayName: r.display_name_override ?? r.display_name ?? null, hasAvatar: r.avatar_image_key != null })
  }
  return out
}

// The name and avatar fields for one author. Guests get neither, and the client shows its own label.
export function authorFields(map: Map<string, AuthorIdentity>, sub: string | null | undefined): { name: string | null; hasAvatar: boolean } {
  if (!sub) return { name: null, hasAvatar: false }
  const id = map.get(sub)
  return { name: id?.displayName ?? null, hasAvatar: id?.hasAvatar ?? false }
}
