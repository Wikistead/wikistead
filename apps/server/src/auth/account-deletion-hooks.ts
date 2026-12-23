// Hooks around account deletion. None are registered by default.
//   guard        extra refusal wherever the built-in guards run
//   beforeErase  before a person is erased from a workspace. Throwing defers to the next pass
//   onCancelled  after a person keeps their account (accounts: applies to all their workspaces)
import type { Sql } from 'postgres'
import type { Tenant } from '@wikistead/types'

export type DeletionGuardHook = (sql: Sql, sub: string) => Promise<'managed_by_directory' | null>
export type BeforeErasureHook = (tenant: Tenant, member: { sub: string; email: string | null; displayName: string | null }, sql: Sql) => Promise<void>
export type DeletionCancelledHook = (tenant: Tenant, sub: string) => Promise<void>

let guardHook: DeletionGuardHook | null = null
let beforeErasureHook: BeforeErasureHook | null = null
let cancelledHook: DeletionCancelledHook | null = null

export function registerAccountDeletionGuard(h: DeletionGuardHook): void { guardHook = h }
export function registerBeforeErasureHook(h: BeforeErasureHook): void { beforeErasureHook = h }
export function registerAccountDeletionCancelledHook(h: DeletionCancelledHook): void { cancelledHook = h }

export function accountDeletionGuardHook(): DeletionGuardHook | null { return guardHook }
export function beforeErasure(): BeforeErasureHook | null { return beforeErasureHook }
export function accountDeletionCancelledHook(): DeletionCancelledHook | null { return cancelledHook }

/** Tests only. */
export function resetAccountDeletionHooks(): void {
  guardHook = null
  beforeErasureHook = null
  cancelledHook = null
}
