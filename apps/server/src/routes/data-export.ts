// Personal data export.
//
//   GET  /me/data-export            state of the user's export (none, pending, ready, failed)
//   POST /me/data-export            request one. Needs fresh reauthentication. Returns 202, builds the
//                                   archive in the background and mails the user when it is ready.
//   GET  /me/data-export/download   the ready archive as a zip
//
// No route takes a subject or export id: everything is keyed on the session's own tenant and subject.
// Guests and API keys are refused, so the file is only handed to the user's own signed-in session.
import type { FastifyInstance } from 'fastify'
import { reauthenticated, locked, countFailure, FACTOR_VERIFY_LOCK_S } from './second-factor.js'
import { problem, tooManyRequests } from '../problem.js'
import { readDataExport, readDownloadableExport, requestDataExport } from '../export/personal-data-job.js'

export const DATA_EXPORT_PATH = '/me/data-export'
export const DATA_EXPORT_DOWNLOAD_PATH = '/me/data-export/download'

export async function dataExportPlugin(app: FastifyInstance) {
  app.get(DATA_EXPORT_PATH, async (req) => {
    return { export: await readDataExport(req.db.sql, req.tenant.id, req.user.sub) }
  })

  app.post<{ Body: { password?: unknown; code?: unknown; passkey?: unknown } }>(DATA_EXPORT_PATH, async (req, reply) => {
    const body = req.body ?? {}
    // Reauthentication with lockout, so a stolen session cannot export the user's data.
    if (await locked(app.valkey, req.tenant.id, req.user.sub)) {
      return tooManyRequests(reply, { code: 'factor_locked', retryAfterS: FACTOR_VERIFY_LOCK_S, detail: 'too many attempts — try again later' })
    }
    if (!(await reauthenticated(app, req as never, body))) {
      await countFailure(app.valkey, req.tenant.id, req.user.sub)
      return problem(reply, 401, 'reauth_required', 're-authenticate to download your data')
    }
    const queued = await requestDataExport(req.db.sql, req.tenant.id, req.user.sub)
    if (!queued) return problem(reply, 409, 'export_pending', 'an export of your data is already being prepared')
    return reply.code(202).send({ export: queued })
  })

  app.get(DATA_EXPORT_DOWNLOAD_PATH, async (req, reply) => {
    const ready = await readDownloadableExport(req.db.sql, req.tenant.id, req.user.sub)
    // Missing, expired or another user's: all return the same 404.
    if (!ready) return problem(reply, 404, 'not_found', 'not found')
    const bytes = await app.storageDriver.getObject(ready.objectName)
    // Plain `filename` for old clients. The web client reads `filename*`.
    const filename = `my-data-${req.tenant.slug.replace(/[^a-z0-9-]/gi, '')}-${new Date().toISOString().slice(0, 10)}.zip`
    return reply
      .header('content-type', 'application/zip')
      .header('content-disposition', `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`)
      .header('cache-control', 'private, no-store')
      .send(Buffer.from(bytes))
  })
}
