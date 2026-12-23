import type { FastifyInstance, FastifyReply } from 'fastify'
import { buildExport, buildSpaceExport, buildTenantExport, buildSelectionExport, ExportTooLargeError, type ExportResult } from '../export/index.js'
import { buildHtmlExport } from '../render/html-export.js'
import { problem, problemFromLegacy } from '../problem.js'

function sendExport(reply: FastifyReply, result: ExportResult) {
  return reply
    .header('content-type', result.contentType)
    // filename* (RFC 5987) so unicode titles survive in the download name.
    .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(result.filename)}`)
    .send(Buffer.from(result.body))
}

// Markdown export of a page subtree (.md for a single page, .zip with images otherwise), a space or the
// whole workspace. The builders do the authorization: an unviewable root or space returns null (404),
// and subtrees and images are filtered by view access.
export async function exportPlugin(app: FastifyInstance) {
  app.get<{ Params: { pageId: string } }>('/pages/:pageId/export', async (req, reply) => {
    const result = await buildExport(req.db, app.fga, app.storageDriver, { userId: req.user.sub, rootId: req.params.pageId })
    if (!result) return problem(reply, 404, 'not_found', 'not found')
    return sendExport(reply, result)
  })

  // A whole space as one ZIP. 413 when it exceeds the size cap.
  app.get<{ Params: { spaceId: string } }>('/spaces/:spaceId/export', async (req, reply) => {
    try {
      const result = await buildSpaceExport(req.db, app.fga, app.storageDriver, { userId: req.user.sub, spaceId: req.params.spaceId })
      if (!result) return problem(reply, 404, 'not_found', 'not found')
      return sendExport(reply, result)
    } catch (e) {
      if (e instanceof ExportTooLargeError) return problemFromLegacy(reply, 413, 'export too large')
      throw e
    }
  })

  // Selected pages from the Pages tab. POST because the selection is sent as a body.
  app.post<{ Params: { spaceId: string }; Body: { pageIds?: unknown } }>('/spaces/:spaceId/pages/bulk-export', async (req, reply) => {
    const pageIds = Array.isArray(req.body?.pageIds) ? req.body.pageIds.filter((x): x is string => typeof x === 'string') : []
    try {
      const result = await buildSelectionExport(req.db, app.fga, app.storageDriver, { userId: req.user.sub, spaceId: req.params.spaceId, pageIds })
      if (!result) return problem(reply, 404, 'not_found', 'not found')
      return sendExport(reply, result)
    } catch (e) {
      if (e instanceof ExportTooLargeError) return problemFromLegacy(reply, 413, 'export too large')
      throw e
    }
  })

  // Every space the caller can view, on all plans and without admin rights. 413 when too large.
  app.get('/export', async (req, reply) => {
    try {
      const result = await buildTenantExport(req.db, app.fga, app.storageDriver, { userId: req.user.sub })
      return sendExport(reply, result)
    } catch (e) {
      if (e instanceof ExportTooLargeError) return problemFromLegacy(reply, 413, 'export too large')
      throw e
    }
  })

  // Single-page HTML export of the published version; 404 when not viewable.
  app.get<{ Params: { pageId: string } }>('/pages/:pageId/export.html', async (req, reply) => {
    const result = await buildHtmlExport(req.db, app.fga, { userId: req.user.sub, pageId: req.params.pageId })
    if (!result) return problem(reply, 404, 'not_found', 'not found')
    return reply
      .header('content-type', result.contentType)
      .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(result.filename)}`)
      .send(result.body)
  })
}
