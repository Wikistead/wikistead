// Workspace removal mail classes, sent to every admin. In their own module to avoid an import cycle
// with outbox.ts (see seat-overage-classes.ts).
export const WORKSPACE_REMOVAL_REQUESTED_CLASS = 'workspace_removal_requested'
/** Last reminder, one week before the purge. */
export const WORKSPACE_REMOVAL_REMINDER_CLASS = 'workspace_removal_reminder'
/** An administrator took the removal back. */
export const WORKSPACE_REMOVAL_RESTORED_CLASS = 'workspace_removal_restored'

/**
 * Classes `claimOutboxBatch` still delivers while a workspace is in its removal window, which
 * otherwise freezes all of its outboxes. Matched by class name, like DELIVER_TO_DEACTIVATED.
 */
export const WORKSPACE_REMOVAL_NOTICE_CLASSES: readonly string[] = [
  WORKSPACE_REMOVAL_REQUESTED_CLASS, WORKSPACE_REMOVAL_REMINDER_CLASS, WORKSPACE_REMOVAL_RESTORED_CLASS,
]

/** Days before the purge that the reminder goes out. */
export const WORKSPACE_REMOVAL_REMINDER_DAYS = 7
