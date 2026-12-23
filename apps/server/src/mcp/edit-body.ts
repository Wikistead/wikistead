import { TAGS_MAX_COUNT } from '../routes/pages.js'
import { cleanTags, editBody, extensionMacroNames, newWarnings, warningsText } from './body.js'
import { toolError, type McpTool } from './tool.js'

type Op = 'append' | 'replace_section' | 'insert_before' | 'insert_after' | 'set_tags'

export const editBodyTool: McpTool = {
  name: 'edit_body',
  title: "Edit a page's draft",
  description:
    "Edit a page's DRAFT body (requires edit access). op 'append' adds a block at the end; 'replace_section' replaces the " +
    "section under a heading; 'insert_before' and 'insert_after' add a block before a heading or after its section; " +
    "'set_tags' replaces the page's tags. The content is CommonMark/GFM with `:::` macros — call " +
    'get_syntax_reference for the notation. Edits the live draft (visible to editors immediately); it does not ' +
    'publish — call publish_page to record a public revision.',
  scope: 'write',
  destructive: true,
  inputSchema: {
    type: 'object',
    properties: {
      pageId: { type: 'string' },
      op: { type: 'string', enum: ['append', 'replace_section', 'insert_before', 'insert_after', 'set_tags'] },
      content: { type: 'string', description: 'the new Markdown (every op but set_tags)' },
      heading: { type: 'string', description: 'target heading text (every op but append and set_tags)' },
      occurrence: { type: 'integer', minimum: 1, description: 'which one, when several headings read the same (1 is the first)' },
      tags: { type: 'array', items: { type: 'string' }, maxItems: TAGS_MAX_COUNT, description: 'for set_tags: all tags the page shall have' },
    },
    required: ['pageId', 'op'],
    additionalProperties: false,
  },
  async run(req, app, principal, args) {
    const { pageId, content, heading, occurrence } = args as { pageId: string; content?: string; heading?: string; occurrence?: number }
    const op = args.op as Op
    if (op === 'set_tags') {
      if (!args.tags) throw toolError('tags is required for set_tags')
      const tags = cleanTags(args.tags as string[])
      await editBody(app, principal, pageId, { op, content: '', tags })
      return `set the tags of page ${pageId} in its draft: ${tags.join(', ') || 'none'}`
    }
    if (!content?.trim()) throw toolError(`content is required for ${op}`)
    if (op !== 'append' && !heading?.trim()) throw toolError(`heading is required for ${op}`)
    const result = await editBody(app, principal, pageId, { op, content, ...(op === 'append' ? {} : { heading, occurrence }) })
    const done = {
      append: `appended to the draft of page ${pageId}`,
      replace_section: `replaced section "${heading}" in the draft of page ${pageId}`,
      insert_before: `inserted before "${heading}" in the draft of page ${pageId}`,
      insert_after: `inserted after section "${heading}" in the draft of page ${pageId}`,
    }[op]
    return done + warningsText(newWarnings(result, await extensionMacroNames(req.db.sql)))
  },
}
