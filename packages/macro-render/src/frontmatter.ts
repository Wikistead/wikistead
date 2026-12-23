// The leading YAML block of a page. Only its `tags:` entry means anything to us. Every other key belongs to
// the author and is never rewritten.

/**
 * The leading frontmatter block of `md`: full fence bounds + inner lines, or null when the document does not start with
 * a `---` fence line (frontmatter is position-0-only, like every SSG).
 */
export function parseFrontmatterBlock(md: string): { from: number; to: number; inner: string } | null {
  if (!/^---[ \t]*(\r?\n|$)/.test(md)) return null;
  const lines = md.split("\n");
  for (let i = 1; i < lines.length; i++) {
    if (/^(---|\.\.\.)[ \t]*\r?$/.test(lines[i]!)) {
      return { from: 0, to: lines.slice(0, i + 1).join("\n").length, inner: lines.slice(1, i).join("\n") };
    }
  }
  return null; // unterminated fence → not frontmatter
}

// Characters that would make a bare word mean something else to a YAML reader.
const needsQuotes = (tag: string): boolean => /[:#{}[\]&*!|>'"%@`]/.test(tag) || /^[-?\s]/.test(tag);
const tagsLine = (tags: readonly string[]): string => `tags: [${tags.map((t) => (needsQuotes(t) ? `"${t}"` : t)).join(", ")}]`;

/**
 * The one replacement that makes `tags` the tags of `md`: the `tags:` entry alone, or a new entry, or a
 * new block. All other text stays as it is, byte for byte.
 */
export function planFrontmatterTags(md: string, tags: readonly string[]): { from: number; deleteCount: number; insert: string } {
  const fm = parseFrontmatterBlock(md);
  if (!fm) {
    if (!tags.length) return { from: 0, deleteCount: 0, insert: "" };
    return { from: 0, deleteCount: 0, insert: `---\n${tagsLine(tags)}\n---\n${md ? "\n" : ""}` };
  }
  const start = md.indexOf("\n") + 1; // the first line after the opening fence
  const eol = md[start - 2] === "\r" ? "\r\n" : "\n";
  const lines = fm.inner.split("\n");
  let from = start;
  for (let i = 0; i < lines.length; i++) {
    if (!/^tags[ \t]*:/.test(lines[i]!)) { from += lines[i]!.length + 1; continue; } // the first entry is the one that counts
    // The entry runs on over the lines that can only continue it: a dash list, or anything indented.
    let end = from + lines[i]!.length;
    for (let j = i + 1; j < lines.length && /^([ \t]+\S|-[ \t]|\])/.test(lines[j]!); j++) end += 1 + lines[j]!.length;
    if (md[end - 1] === "\r") end--;
    return { from, deleteCount: end - from, insert: tagsLine(tags) };
  }
  return { from: start, deleteCount: 0, insert: tags.length ? tagsLine(tags) + eol : "" };
}
