// Resolves tenant-configurable revision retention for both the settings route and the GC script.
// Computed from the current plan on every call, so a downgrade disables the days setting immediately
// without erasing the stored value.
import { resolveEntitlements } from '@wikistead/entitlements'

// Must match the literal in the prune_revisions() trigger (migration 143), which a test checks.
export const REVISION_MAX_VERSIONS_CEILING = 200

// A tenant-configured days cutoff gets the same 30-day grace as the plan-driven one before deletion.
export const REVISION_RETENTION_GRACE_DAYS = 30

export interface RevisionRetentionSettings { days: number | null; maxVersions: number | null }

export interface RevisionRetentionResolution {
  // False when the plan already caps history (finite historyRetentionDays), so no second cutoff is stacked on it.
  daysAxisAvailable: boolean
  daysCeiling: number            // Infinity = none
  maxVersionsCeiling: number
  effectiveDays: number | null   // null = no additional cutoff (axis unavailable, or the tenant never set it)
  effectiveMaxVersions: number   // always finite: min(setting ?? ceiling, ceiling)
  deleteCutoffDays: number | null // effectiveDays + grace
}

export function resolveRevisionRetention(plan: string, settings: RevisionRetentionSettings): RevisionRetentionResolution {
  const ceiling = resolveEntitlements(plan).historyRetentionDays
  const daysAxisAvailable = !isFinite(ceiling)
  const effectiveDays = daysAxisAvailable && settings.days != null ? Math.min(settings.days, ceiling) : null
  const effectiveMaxVersions = Math.min(settings.maxVersions ?? REVISION_MAX_VERSIONS_CEILING, REVISION_MAX_VERSIONS_CEILING)
  return {
    daysAxisAvailable,
    daysCeiling: ceiling,
    maxVersionsCeiling: REVISION_MAX_VERSIONS_CEILING,
    effectiveDays,
    effectiveMaxVersions,
    deleteCutoffDays: effectiveDays != null ? effectiveDays + REVISION_RETENTION_GRACE_DAYS : null,
  }
}
