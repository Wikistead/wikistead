// Compile-time check of the audit-change field allowlist: if `AuditChangeField` widened to `string`, the
// `@ts-expect-error` below would be unused and typecheck would fail. Another test checks the directive
// is still there.
import type { AuditChanges } from '../audit/sink.js'

// Permitted fields that typecheck.
export const allowed: AuditChanges = { second_factor_kinds: { from: 'any', to: 'passkey' } }
export const allowedSso: AuditChanges = { sso_required: { from: false, to: true } }
export const allowedScimPending: AuditChanges = { pending_scim_removal_reason: { from: null, to: 'last_admin' } }
export const allowedSeatQuantity: AuditChanges = { seat_quantity: { from: 5, to: 8 } }

// @ts-expect-error a factor's label is what a member wrote about their own device: it names no
// tenant object, and it would be published to every holder of `view_audit` in a row nothing can amend.
export const refused: AuditChanges = { factor_label: { from: 'my phone', to: 'work key' } }
