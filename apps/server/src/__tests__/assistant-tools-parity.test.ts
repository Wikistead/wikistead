// routes/mcp.ts's TOOLS and ASSISTANT_TOOLS share one authorized core. Every tool name must exist
// in both catalogues or have an exemption with a reason.
import { describe, it, expect } from 'vitest'
import { TOOLS } from '../routes/mcp.js'
import { ASSISTANT_TOOLS } from '../ai/assistant-tools.js'

// Names in routes/mcp.ts's TOOLS with no assistant-side counterpart, and why.
const MCP_ONLY_EXEMPTIONS: Record<string, string> = {
  get_syntax_reference: "static macro-notation reference text: not one of the nine shared authorized functions (fillAuthorizedPage+filterAuthorized, getPublished, listAllSpaces, listPagesFlat, getBacklinks, createPage, mcpEditDraft, publishPage, createPageComment), so the assistant tool layer has nothing to wrap.",
  // External clients need these. In the app the same actions are on screen next to the assistant panel.
  diff_page: 'The panel shows its own before/after preview of an edit, and the app has the history dialog.',
  rename_page: 'The title of the open page is editable right beside the panel.',
  move_page: 'The page tree beside the panel moves pages.',
  create_space: 'An administrative act with its own dialog in the app.',
  suggest_links: 'The related pages are listed beside the page.',
  list_templates: 'The new-page dialog offers the templates.',
  list_tags: 'The tag field completes tags itself.',
  list_versions: 'The history dialog of the open page.',
  restore_version: 'The history dialog restores, after asking.',
  trash_page: 'The page menu moves a page to the trash, after asking.',
  get_attachments: 'The files panel of the open page.',
  create_upload: 'A person drops the file into the editor.',
  confirm_upload: 'The editor confirms its own uploads.',
  list_comments: 'The comment panel shows the threads of the open page.',
  resolve_comment: 'The comment panel resolves threads.',
  list_people: 'The comment box completes names itself.',
}
// Names in ASSISTANT_TOOLS with no MCP-side counterpart, and why (e.g. tools that read the current
// page or selection).
const ASSISTANT_ONLY_EXEMPTIONS: Record<string, string> = {}

describe('assistant and MCP tool catalogues match by name', () => {
  it('both catalogues are loaded', () => {
    expect(TOOLS.length, 'routes/mcp.ts TOOLS is empty').toBeGreaterThanOrEqual(9)
    expect(ASSISTANT_TOOLS.length, 'ASSISTANT_TOOLS is empty').toBeGreaterThanOrEqual(9)
  })

  it('every MCP tool has an assistant counterpart or an exemption', () => {
    const assistantNames = new Set(ASSISTANT_TOOLS.map((t) => t.name))
    const missing = TOOLS.map((t) => t.name).filter((n) => !assistantNames.has(n) && !(n in MCP_ONLY_EXEMPTIONS))
    expect(missing, 'an MCP tool has no assistant counterpart and no named exemption').toEqual([])
  })

  it('every assistant tool has an MCP counterpart or an exemption', () => {
    const mcpNames = new Set(TOOLS.map((t) => t.name))
    const stray = ASSISTANT_TOOLS.map((t) => t.name).filter((n) => !mcpNames.has(n) && !(n in ASSISTANT_ONLY_EXEMPTIONS))
    expect(stray, 'an assistant tool has no MCP counterpart and no named exemption').toEqual([])
  })

  it('every exemption has a reason', () => {
    for (const [name, reason] of Object.entries({ ...MCP_ONLY_EXEMPTIONS, ...ASSISTANT_ONLY_EXEMPTIONS })) {
      expect(reason, `exemption "${name}" has no reason string`).toBeTruthy()
      expect(reason.length, `exemption "${name}"'s reason is too short`).toBeGreaterThan(10)
    }
  })

  it('exempted tools are really absent from the other catalogue', () => {
    const assistantNames = new Set(ASSISTANT_TOOLS.map((t) => t.name))
    for (const name of Object.keys(MCP_ONLY_EXEMPTIONS)) {
      expect(assistantNames.has(name), `"${name}" is exempted as MCP-only but the assistant has it; remove the exemption`).toBe(false)
    }
    const mcpNames = new Set(TOOLS.map((t) => t.name))
    for (const name of Object.keys(ASSISTANT_ONLY_EXEMPTIONS)) {
      expect(mcpNames.has(name), `"${name}" is exempted as assistant-only but MCP has it; remove the exemption`).toBe(false)
    }
  })
})
