// Class names for "your sign-in details changed" notices. In their own module to avoid an import
// cycle with outbox.ts (see seat-overage-classes.ts). One class per notice, since outbox rows carry
// no payload.
export const PASSWORD_CHANGED_CLASS = 'password_changed'
export const PASSWORD_RESET_CLASS = 'password_reset'
export const PASSWORD_REMOVED_BY_ADMIN_CLASS = 'password_removed_by_admin'
export const FACTOR_ADDED_CLASS = 'factor_added'
export const FACTOR_REMOVED_CLASS = 'factor_removed'
export const FACTOR_REMOVED_BY_ADMIN_CLASS = 'factor_removed_by_admin'
/** The only class whose row carries its own recipient (`to_address`): the address before the change. */
export const EMAIL_CHANGED_CLASS = 'email_changed'
export const OTHER_SESSIONS_SIGNED_OUT_CLASS = 'other_sessions_signed_out'
/** An app connected through MCP was disconnected by the member. */
export const APP_DISCONNECTED_CLASS = 'app_disconnected'
export const IDENTITY_LINKED_CLASS = 'identity_linked'
export const IDENTITY_UNLINKED_CLASS = 'identity_unlinked'
export const IDENTITY_UNLINKED_BY_ADMIN_CLASS = 'identity_unlinked_by_admin'

/** All sign-in change classes. These are delivered even to deactivated members. */
export const SECURITY_CHANGE_CLASSES = [
  PASSWORD_CHANGED_CLASS, PASSWORD_RESET_CLASS, PASSWORD_REMOVED_BY_ADMIN_CLASS,
  FACTOR_ADDED_CLASS, FACTOR_REMOVED_CLASS, FACTOR_REMOVED_BY_ADMIN_CLASS,
  EMAIL_CHANGED_CLASS, OTHER_SESSIONS_SIGNED_OUT_CLASS, APP_DISCONNECTED_CLASS,
  IDENTITY_LINKED_CLASS, IDENTITY_UNLINKED_CLASS, IDENTITY_UNLINKED_BY_ADMIN_CLASS,
] as const
export type SecurityChangeClass = (typeof SECURITY_CHANGE_CLASSES)[number]
