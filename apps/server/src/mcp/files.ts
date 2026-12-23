import { confirmAttachment, downloadAttachment, listAttachments, presignAttachment, ATTACHMENTS_PAGE_LIMIT } from '../routes/attachments.js'
import { refusal, type McpTool } from './tool.js'

// Files of a page. The bytes never pass through a tool call: the caller gets a short-lived link that
// reads or writes exactly one object, issued only after the gate of the page the file belongs to.

export const getAttachmentsTool: McpTool = {
  name: 'get_attachments',
  title: 'List or download the files of a page',
  description: 'List the files attached to a page with their ids. With attachmentId: a download link for that file, valid for 5 minutes.',
  scope: 'read',
  inputSchema: {
    type: 'object',
    properties: { pageId: { type: 'string' }, attachmentId: { type: 'string' } },
    required: ['pageId'],
    additionalProperties: false,
  },
  async run(req, app, principal, args) {
    const { pageId, attachmentId } = args as { pageId: string; attachmentId?: string }
    if (attachmentId !== undefined) {
      // Check the file's own page: a visible page may reference a file on a hidden one.
      const file = await downloadAttachment(req.db, app.storageDriver, app.fga, { id: attachmentId, subject: `user:${principal.sub}` })
        .catch((e: unknown) => { throw refusal(e, 'attachment not found') })
      return `${file.filename}${file.sizeBytes === null ? '' : ` (${file.sizeBytes} bytes)`}\n${file.downloadUrl}\n(valid until ${file.expiresAt}; anyone with the link can use it until then)`
    }
    const files = await listAttachments(req.db, app.fga, { pageId, userId: principal.sub })
      .catch((e: unknown) => { throw refusal(e, 'page not found') })
    if (!files.length) return 'no files'
    const lines = files.map((a) => `- ${a.filename} (${a.id}) · ${a.contentType}${a.sizeBytes === null ? '' : ` · ${a.sizeBytes} bytes`}`)
    if (files.length === ATTACHMENTS_PAGE_LIMIT) lines.push(`(only the first ${ATTACHMENTS_PAGE_LIMIT} are listed)`)
    return lines.join('\n')
  },
}

export const createUploadTool: McpTool = {
  name: 'create_upload',
  title: 'Start uploading a file',
  description: 'Get a link to upload one file to a page (requires edit access). Send the bytes with HTTP PUT and the same Content-Type within 15 minutes, then call confirm_upload.',
  scope: 'write',
  inputSchema: {
    type: 'object',
    properties: {
      pageId: { type: 'string' },
      filename: { type: 'string' },
      contentType: { type: 'string', description: 'for example image/png' },
      size: { type: 'integer', minimum: 1, description: 'in bytes' },
    },
    required: ['pageId', 'filename', 'contentType', 'size'],
    additionalProperties: false,
  },
  async run(req, app, principal, args) {
    const { pageId, filename, contentType, size } = args as { pageId: string; filename: string; contentType: string; size: number }
    const up = await presignAttachment(req.db, app.storageDriver, app.fga, {
      tenantId: principal.tenantId, plan: req.tenant.plan, pageId, userId: principal.sub, filename, contentType, sizeBytes: size,
    }).catch((e: unknown) => { throw refusal(e, 'cannot add files to that page') })
    return `attachment ${up.attachmentId}\nPUT ${up.uploadUrl}\nContent-Type: ${contentType}\n(valid until ${up.expiresAt}; then call confirm_upload with the attachment id)`
  },
}

export const confirmUploadTool: McpTool = {
  name: 'confirm_upload',
  title: 'Finish uploading a file',
  description: 'Attach the uploaded file to its page. Returns the Markdown that shows or links it, to insert with edit_body.',
  scope: 'write',
  inputSchema: { type: 'object', properties: { attachmentId: { type: 'string' } }, required: ['attachmentId'], additionalProperties: false },
  async run(req, app, principal, args) {
    const a = await confirmAttachment(req.db, app.storageDriver, app.fga, { id: args.attachmentId as string, tenantId: principal.tenantId, userId: principal.sub })
      .catch((e: unknown) => { throw refusal(e, 'attachment not found') })
    const label = a.filename.replace(/[[\]\\\s]+/g, ' ').trim()
    return `attached ${a.filename} (${a.sizeBytes} bytes). Markdown:\n${a.contentType.startsWith('image/') ? '!' : ''}[${label}](wks-attachment:${a.id})`
  },
}
