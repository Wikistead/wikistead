// The page icon lives in the leading YAML frontmatter as `icon: 📘` (the key other tools read too), so it
// round-trips through plain Markdown. `pages.icon` and the search document only copy it for listings.
// Only an emoji is accepted. Free text or a URL yields null so `icon: draft` never shows up in the tree.

const ICON_MAX_LEN = 32

export function normalizePageIcon(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  let s = raw.trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1).trim()
  if (!s || s.length > ICON_MAX_LEN || /\s/u.test(s)) return null
  if (!/[\p{Extended_Pictographic}\p{Regional_Indicator}⃣]/u.test(s)) return null
  if (/[\p{L}\p{N}]{2,}/u.test(s)) return null // words are not an emoji
  return s
}

// The `icon:` of the leading frontmatter block (position 0 only, `---` … `---`/`...`), or null.
export function extractFrontmatterIcon(md: string | null | undefined): string | null {
  if (!md || !/^---[ \t]*(\r?\n|$)/.test(md)) return null
  const lines = md.split('\n')
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!
    if (/^(---|\.\.\.)[ \t]*\r?$/.test(line)) return null // closed without an icon
    const m = /^icon[ \t]*:[ \t]*(.*?)[ \t]*\r?$/.exec(line)
    if (m) {
      // An unterminated fence is not frontmatter.
      const closed = lines.slice(i + 1).some((l) => /^(---|\.\.\.)[ \t]*\r?$/.test(l))
      return closed ? normalizePageIcon(m[1]!) : null
    }
  }
  return null
}
