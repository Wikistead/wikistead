import { describe, expect, it } from 'vitest'
import { extractFrontmatterIcon, normalizePageIcon } from '../page-icon.js'

// The server projects the frontmatter `icon:` of the published Markdown into pages.icon and the
// search document. The extractor must agree with the web helper and refuse anything that is not an emoji.
describe('extractFrontmatterIcon', () => {
  it('reads the icon from the leading frontmatter', () => {
    expect(extractFrontmatterIcon('---\nicon: 📘\n---\n# T')).toBe('📘')
    expect(extractFrontmatterIcon("---\ntags: [a]\nicon: '🚀'\n---\nx")).toBe('🚀')
    expect(extractFrontmatterIcon('---\r\nicon: 👩‍💻\r\n---\r\nx')).toBe('👩‍💻')
  })

  it('returns null for no frontmatter, no icon, text, or an unterminated block', () => {
    expect(extractFrontmatterIcon(null)).toBeNull()
    expect(extractFrontmatterIcon('# x\n')).toBeNull()
    expect(extractFrontmatterIcon('---\ntags: [a]\n---\nicon: 📘\n')).toBeNull()
    expect(extractFrontmatterIcon('---\nicon: notes\n---\n')).toBeNull()
    expect(extractFrontmatterIcon('---\nicon: 📘\n')).toBeNull()
    expect(normalizePageIcon('<img src=x>')).toBeNull()
    expect(normalizePageIcon('x'.repeat(40) + '📘')).toBeNull()
  })
})
