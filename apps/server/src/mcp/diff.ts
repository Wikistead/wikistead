// A unified line diff for the MCP `diff_page` tool. Unlike the history dialog's diff, it is bounded,
// since the server is handed the texts by a client.

type Line = { sign: ' ' | '-' | '+'; text: string }
const CONTEXT = 3
const MAX_TABLE_CELLS = 4_000_000

/** Unified hunks turning `from` into `to`, or the empty string when they are equal. */
export function unifiedDiff(from: string, to: string): string {
  if (from === to) return ''
  const lines = diffLines(from ? from.split('\n') : [], to ? to.split('\n') : [])
  const out: string[] = []
  let oldNo = 1
  let newNo = 1
  for (let i = 0; i < lines.length;) {
    const next = lines.findIndex((l, k) => k >= i && l.sign !== ' ')
    if (next === -1) break
    const start = Math.max(i, next - CONTEXT)
    oldNo += start - i
    newNo += start - i
    // The hunk runs until more than two contexts' worth of unchanged lines follow a change.
    let end = next + 1
    for (let same = 0, k = next + 1; k < lines.length && same <= CONTEXT * 2; k++) {
      if (lines[k]!.sign === ' ') same++
      else { same = 0; end = k + 1 }
    }
    const hunk = lines.slice(start, Math.min(lines.length, end + CONTEXT))
    const olds = hunk.filter((l) => l.sign !== '+').length
    const news = hunk.filter((l) => l.sign !== '-').length
    out.push(`@@ -${oldNo},${olds} +${newNo},${news} @@`, ...hunk.map((l) => l.sign + l.text))
    oldNo += olds
    newNo += news
    i = start + hunk.length
  }
  return out.join('\n')
}

function diffLines(a: string[], b: string[]): Line[] {
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const line = (sign: Line['sign']) => (text: string): Line => ({ sign, text })
  return [
    ...a.slice(0, head).map(line(' ')),
    ...middle(a.slice(head, a.length - tail), b.slice(head, b.length - tail)),
    ...a.slice(a.length - tail).map(line(' ')),
  ]
}

function middle(a: string[], b: string[]): Line[] {
  const [m, n] = [a.length, b.length]
  const out: Line[] = []
  let [i, j] = [0, 0]
  // Two large, very different texts: replace all lines instead of building the table.
  if ((m + 1) * (n + 1) <= MAX_TABLE_CELLS) {
    const w = n + 1
    const lcs = new Uint32Array((m + 1) * w)
    for (let x = m - 1; x >= 0; x--) {
      for (let y = n - 1; y >= 0; y--) {
        lcs[x * w + y] = a[x] === b[y] ? lcs[(x + 1) * w + y + 1]! + 1 : Math.max(lcs[(x + 1) * w + y]!, lcs[x * w + y + 1]!)
      }
    }
    while (i < m && j < n) {
      if (a[i] === b[j]) { out.push({ sign: ' ', text: a[i]! }); i++; j++ }
      else if (lcs[(i + 1) * w + j]! >= lcs[i * w + j + 1]!) out.push({ sign: '-', text: a[i++]! })
      else out.push({ sign: '+', text: b[j++]! })
    }
  }
  while (i < m) out.push({ sign: '-', text: a[i++]! })
  while (j < n) out.push({ sign: '+', text: b[j++]! })
  return out
}
