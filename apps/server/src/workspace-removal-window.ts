// The two durations a workspace removal promises, quoted by the UI, the terms and the privacy policy.
// Separate so the removal sweep can import them without the HTTP routes.

/** Same horizon as the page trash (`TRASH_RETENTION_DAYS`). */
export const WORKSPACE_REMOVAL_GRACE_DAYS = 30
/** How long a removed workspace can still exist inside a backup after the sweep. */
export const BACKUP_RETENTION_DAYS = 14
