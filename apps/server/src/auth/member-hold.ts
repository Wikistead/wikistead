// What a signed-in member may still do while their seat is paused by a plan with fewer seats
// (`deactivated_at`), or while their own account deletion is pending. Paths match exactly.
import { ACCOUNT_DELETION_PATH, ACCOUNT_DELETION_LINK_PATH } from '../routes/account-deletion.js'
import { DATA_EXPORT_PATH, DATA_EXPORT_DOWNLOAD_PATH } from '../routes/data-export.js'
import { LEAVE_WORKSPACE_PATH } from '../routes/leave-workspace.js'

const SESSION_BASICS = ['GET /auth/me', 'POST /auth/logout']

/** The "Keep my account" screen. */
const DELETION_HOLD_ROUTES = new Set([...SESSION_BASICS, `GET ${ACCOUNT_DELETION_PATH}`, `DELETE ${ACCOUNT_DELETION_PATH}`])

/** The "seat paused" screen: export their own data, delete the account, leave. Nothing that reads the workspace. */
export const PAUSED_SEAT_ROUTES: ReadonlySet<string> = new Set([
  ...SESSION_BASICS,
  `GET ${DATA_EXPORT_PATH}`, `POST ${DATA_EXPORT_PATH}`, `GET ${DATA_EXPORT_DOWNLOAD_PATH}`,
  `GET ${ACCOUNT_DELETION_PATH}`, `POST ${ACCOUNT_DELETION_PATH}`, `DELETE ${ACCOUNT_DELETION_PATH}`, `POST ${ACCOUNT_DELETION_LINK_PATH}`,
  `POST ${LEAVE_WORKSPACE_PATH}`,
  // The first two need fresh reauthentication: which proofs the person has, and how to give one.
  'GET /me/factors', 'GET /me/recovery-codes', 'POST /me/recovery-codes/challenge', 'POST /auth/reauth/start',
])

const key = (method: string, url: string) => `${method} ${url.split('?', 1)[0]}`
export const allowedDuringDeletionHold = (method: string, url: string): boolean => DELETION_HOLD_ROUTES.has(key(method, url))
export const allowedWhileSeatPaused = (method: string, url: string): boolean => PAUSED_SEAT_ROUTES.has(key(method, url))
