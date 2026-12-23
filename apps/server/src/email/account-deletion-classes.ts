// Account deletion mail classes. In their own module to avoid an import cycle with outbox.ts (see
// seat-overage-classes.ts).
export const ACCOUNT_DELETION_SCHEDULED_CLASS = 'account_deletion_scheduled'
/** The hard delete found the person to be the last administrator of a workspace with other members. */
export const ACCOUNT_DELETION_BLOCKED_SOLE_ADMIN_CLASS = 'account_deletion_blocked_sole_admin'
/** The hard delete found the person to be the only member left, with no workspace removal scheduled. */
export const ACCOUNT_DELETION_BLOCKED_SOLE_MEMBER_CLASS = 'account_deletion_blocked_sole_member'
/** The same blocked hard delete, sent to the other admins. */
export const ACCOUNT_DELETION_BLOCKED_ADMIN_NOTICE_CLASS = 'account_deletion_blocked_admin_notice'
