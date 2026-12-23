// The mail that says a person's data export is ready.
//
// Transactional, like account-deletion-builder.ts: no unsubscribe, no fold key. The mail carries no file or token;
// the link opens Settings, where the signed-in user downloads the archive, so a forwarded mail grants nothing.
// The expiry date is the row's `created_at` plus seven days.
import { renderNotice, type MailContext } from './layout.js'
import { registerEmailBuilder, type EmailBuildResult, type EmailOutboxRow } from './outbox.js'
import { dataExportReadySubject, dataExportReadyBody, dataExportOpenLabel } from './catalog.js'
import { DATA_EXPORT_READY_CLASS } from './data-export-classes.js'
import { formatNoticeTime } from './notice-time.js'
import { DATA_EXPORT_TTL_DAYS } from '../export/personal-data-job.js'

export const DATA_EXPORT_PAGE_PATH = '/settings/account/data'

export async function buildDataExportReadyEmail(rows: EmailOutboxRow[], ctx: MailContext): Promise<EmailBuildResult> {
  const row = rows[rows.length - 1]
  const at = row?.created_at ? new Date(row.created_at) : null
  if (!at || Number.isNaN(at.getTime())) return { kind: 'skip', reason: 'no ready time on the row' }
  const expires = new Date(at.getTime() + DATA_EXPORT_TTL_DAYS * 86_400_000)
  const body = dataExportReadyBody(ctx.locale, formatNoticeTime(expires, ctx.locale))
  const button = ctx.baseUrl ? { label: dataExportOpenLabel(ctx.locale), href: `${ctx.baseUrl}${DATA_EXPORT_PAGE_PATH}` } : undefined
  return { kind: 'send', message: renderNotice(ctx, dataExportReadySubject(ctx.locale), body, { button }) }
}

registerEmailBuilder(DATA_EXPORT_READY_CLASS, buildDataExportReadyEmail)
