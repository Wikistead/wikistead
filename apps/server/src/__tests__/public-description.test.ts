import { describe, it, expect } from 'vitest'
import { descriptionFromMd } from '../routes/public-shell.js'

describe('the description of a public page', () => {
  it('keeps the words of links and drops images', () => {
    expect(descriptionFromMd('a ![pic](x) [b [c](d) e] [f] (g) [h](i')).toBe('a b [c e] [f] (g) [h](i')
  })

  it('is what it was', () => {
    const before = (md: string) => md.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\s+/g, ' ').trim()
    const pieces = ['a', 'b ', '[', '![', ']', '](', '(', ')', '!', ' ']
    let seed = 1
    const next = (max: number) => { seed = (seed * 48_271) % 2_147_483_647; return seed % max }
    for (let i = 0; i < 20_000; i++) {
      const md = Array.from({ length: 1 + next(20) }, () => pieces[next(pieces.length)]!).join('')
      expect(descriptionFromMd(md), JSON.stringify(md)).toBe(before(md))
    }
  })

  it('is made in one pass over the page', () => {
    // For four times the text: about 4 times as long, or 16 when each bracket reads to the end.
    const best = (md: string) => Math.min(...Array.from({ length: 5 }, () => { const t = performance.now(); descriptionFromMd(md); return performance.now() - t }))
    for (const open of ['[', '![', '[a](']) {
      best(open.repeat(10_000))
      expect(best(open.repeat(40_000)) / Math.max(best(open.repeat(10_000)), 1)).toBeLessThan(9)
    }
  })
})
