import { describe, expect, it } from 'vitest'
import { unifiedDiff } from '../mcp/diff.js'

// Apply the hunks as `patch` would, checking context and removed lines against the old text.
function patch(from: string, diff: string): string {
  const old = from ? from.split('\n') : []
  const out: string[] = []
  let at = 0
  let left = 0
  for (const line of diff ? diff.split('\n') : []) {
    const h = left === 0 ? /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(line) : null
    if (h) {
      while (at < Number(h[1]) - 1) out.push(old[at++]!)
      expect(out.length + 1).toBe(Number(h[3]))
      left = Number(h[2]) + Number(h[4])
      continue
    }
    if (line[0] !== '+') expect(old[at]).toBe(line.slice(1))
    if (line[0] !== '-') out.push(line.slice(1))
    if (line[0] !== '+') at++
    left -= line[0] === ' ' ? 2 : 1
  }
  return [...out, ...old.slice(at)].join('\n')
}

describe('unifiedDiff', () => {
  it('is empty for equal texts and shows a change with its context', () => {
    expect(unifiedDiff('a\nb', 'a\nb')).toBe('')
    expect(unifiedDiff('1\n2\n3\n4\n5', '1\n2\nthree\n4\n5')).toBe('@@ -1,5 +1,5 @@\n 1\n 2\n-3\n+three\n 4\n 5')
  })

  it('splits distant changes into hunks that apply', () => {
    const lines = Array.from({ length: 60 }, (_, i) => `line ${i}`)
    const from = lines.join('\n')
    const to = lines.flatMap((l, i) => (i === 3 ? [] : i === 40 ? ['new', l] : i === 41 ? ['changed'] : [l])).join('\n')
    const diff = unifiedDiff(from, to)
    expect(diff.match(/^@@/gm)).toHaveLength(2)
    expect(patch(from, diff)).toBe(to)
  })

  it('round-trips random edits', () => {
    let seed = 7
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n
    for (let k = 0; k < 200; k++) {
      const make = () => Array.from({ length: rnd(25) + 1 }, () => 'abc'[rnd(3)]).join('\n')
      const [from, to] = [make(), make()]
      expect(patch(from, unifiedDiff(from, to))).toBe(to)
    }
  })

  it('answers two large unrelated texts without a table', () => {
    const big = (p: string) => Array.from({ length: 60_000 }, (_, i) => `${p}${i}`).join('\n')
    const started = Date.now()
    expect(unifiedDiff(big('a'), big('b')).startsWith('@@ -1,60000 +1,60000 @@')).toBe(true)
    expect(Date.now() - started).toBeLessThan(5_000)
  })
})
