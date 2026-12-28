// The HTML converter behind the Confluence, HTML and Word imports. The rule it is held to: every word
// and link of the source is in the result, in order, and whatever lost its form is in the report.
import { describe, it, expect } from 'vitest'
import { htmlToMarkdown, genericHtmlDialect } from '../import/html-to-markdown.js'
import { confluenceHtmlToMarkdown } from '../import/confluence.js'
import { prepareAnyImport } from '../import/file-import.js'
import { htmlFacts, markdownFacts, firstDifference } from './helpers/import-facts.js'

const convert = (html: string) => htmlToMarkdown(html, 'T', genericHtmlDialect())
const md = (html: string) => convert(html).markdown.replace(/\n$/, '')
const codes = (html: string) => convert(html).degraded.map((d) => d.code)

describe('blocks inside a list item', () => {
  it('keeps the lines of a code block', () => {
    expect(md('<ol><li>Install it<pre><code class="language-sh">a\n\n  b</code></pre></li><li>Next</li></ol>'))
      .toBe('1. Install it\n\n   ```sh\n   a\n\n     b\n   ```\n\n2. Next')
  })

  it('keeps paragraphs apart', () => {
    expect(md('<ul><li><p>Install it</p><p>Then run:</p></li></ul>')).toBe('- Install it\n\n  Then run:')
  })

  it('keeps a table', () => {
    expect(md('<ul><li>See<table><tr><th>x</th><th>y</th></tr><tr><td>1</td><td>2</td></tr></table></li></ul>'))
      .toBe('- See\n\n  | x | y |\n  |---|---|\n  | 1 | 2 |')
  })

  it('keeps a list placed directly in a list, and the text around it', () => {
    expect(md('<ul><li>a</li><ul><li>b</li></ul><li>c</li>loose</ul>')).toBe('- a\n  - b\n\n- c\n\n  loose')
  })

  it('indents a list under a numbered item far enough to belong to it', () => {
    expect(md('<ol start="9"><li>a<ul><li>b</li></ul></li><li>c<ol><li>d</li></ol></li></ol>'))
      .toBe('9. a\n   - b\n10. c\n    1. d')
  })

  it('does not join two lists in a row', () => {
    expect(md('<ol><li>a</li></ol><ol><li>b</li></ol>')).toBe('1. a\n\n1) b')
  })
})

describe('tables', () => {
  it('keeps the cells of a row longer than the header', () => {
    expect(md('<table><tr><th>A</th></tr><tr><td>1</td><td>2</td></tr></table>')).toBe('| A |  |\n|---|---|\n| 1 | 2 |')
  })

  it('puts cells after a merged one in their own column, and says cells were merged', () => {
    const html = '<table><tr><th colspan="2">A</th><th>B</th></tr><tr><td rowspan="2">1</td><td>2</td><td>3</td></tr><tr><td>4</td><td>5</td></tr></table>'
    expect(md(html)).toBe('| A |  | B |\n|---|---|---|\n| 1 | 2 | 3 |\n|  | 4 | 5 |')
    expect(codes(html)).toEqual(['mergedCellsFlattened'])
  })

  it('keeps the paragraphs of a cell apart', () => {
    expect(md('<table><tr><td><p>one</p><p>two</p></td></tr></table>')).toBe('| one<br>two |\n|---|')
  })

  it('writes a list, code and a table in a cell as lines, and counts the cells', () => {
    const { markdown, degraded } = convert('<table><tr><td><ul><li>a<ul><li>b</li></ul></li><li>c</li></ul></td><td><pre>x|\n y</pre></td>'
      + '<td><table><tr><td>p</td><td>q</td></tr></table></td><td>plain</td></tr></table>')
    expect(markdown.split('\n')[0]).toBe('| - a<br>\u00a0\u00a0- b<br>- c | `x\\|`<br>`\u00a0y` | p / q | plain |')
    expect(degraded).toEqual([expect.objectContaining({ code: 'tableCellFlattened', params: { count: 3 } })])
  })

  it('keeps the caption', () => {
    expect(md('<table><caption>Prices</caption><tr><th>A</th></tr></table>')).toBe('Prices\n\n| A |\n|---|')
  })

  it('does not grow without limit through its spans', () => {
    const cells = '<td colspan="100000" rowspan="100000">x</td>'.repeat(200)
    const { markdown } = convert(`<table>${`<tr>${cells}</tr>`.repeat(200)}</table>`)
    expect(markdown.length).toBeLessThan(5_000_000)
  })
})

describe('text and marks', () => {
  it('keeps the links and bold text of a div', () => {
    expect(md('<div>See <a href="https://a.example/x">the <b>docs</b></a> and <b>this</b>.</div>'))
      .toBe('See [the **docs**](https://a.example/x) and **this**.')
  })

  it('moves marks around blocks into them', () => {
    expect(md('<b><p>one</p><p>two</p></b><a href="https://a.example/"><div>three</div></a>'))
      .toBe('**one**\n\n**two**\n\n[three](https://a.example/)')
  })

  it('keeps the space a mark ends with, and closes it where Markdown reads the close', () => {
    expect(md('<p><b>Shipped </b>now. <b>Note:</b>text</p>')).toBe('**Shipped** now. **Note**:text')
  })

  it('writes neighbouring runs of the same mark as one', () => {
    expect(md('<p><b>a</b><b>b</b></p>')).toBe('**ab**')
  })

  it('escapes only what would be read as notation', () => {
    expect(md('<p>5 * 3, snake_case, a|b, C:\\dir, &lt;b&gt; [x] *y* &amp;lt; $5</p>'))
      .toBe('5 * 3, snake_case, a|b, C:\\dir, \\<b> \\[x] \\*y\\* \\&lt; $5')
    expect(md('<p># no heading</p><p>1. no list</p><p>:::note</p><p>- x</p>'))
      .toBe('\\# no heading\n\n1\\. no list\n\n\\:::note\n\n\\- x')
  })

  it('does not open front matter with a rule on the first line', () => {
    expect(md('<hr><p>a: 1</p><hr><p>b</p>')).toBe('***\n\na: 1\n\n---\n\nb')
  })
})

describe('code', () => {
  it('leaves out the tags inside a pre', () => {
    expect(md('<pre><code class="language-js"><span>const</span> a = 1 &lt; 2</code></pre>')).toBe('```js\nconst a = 1 < 2\n```')
  })

  it('uses a fence longer than the backticks in the code', () => {
    expect(md('<pre>a\n```\nb</pre>')).toBe('````\na\n```\nb\n````')
    expect(md('<p><code>a`b</code></p>')).toBe('``a`b``')
  })

  it('keeps blank lines, and line breaks written as tags', () => {
    expect(md('<pre>a\n\n\n\nb<br>c<div>d</div></pre>')).toBe('```\na\n\n\n\nb\nc\nd\n```')
  })
})

describe('what Markdown cannot hold is named', () => {
  it('underline, superscript and form fields', () => {
    const { markdown, degraded } = convert('<p><u>a</u> x<sup>2</sup> <input value="typed"></p>')
    expect(markdown).toBe('a x2 typed\n')
    expect(degraded.map((d) => d.params?.tag)).toEqual(['u', 'sup', 'input'])
  })

  it('a frame, with a link to it', () => {
    const { markdown, degraded } = convert('<p>Map: <iframe src="https://maps.example/1"></iframe></p>')
    expect(markdown).toBe('Map: [https://maps.example/1](https://maps.example/1)\n')
    expect(degraded).toEqual([expect.objectContaining({ code: 'embeddedContentDropped' })])
  })

  it('a frame the sanitizer removed from an HTML file', async () => {
    const p = await prepareAnyImport(new TextEncoder().encode('<p>Map</p><iframe src="https://maps.example/1"></iframe><svg><text>no</text></svg>'), 'a.html')
    expect(p.extraDegradations.map((d) => d.params?.name)).toEqual(['iframe: https://maps.example/1', 'svg'])
  })
})

describe('markup an export leaves unclosed', () => {
  it('does not take the rest of the page into it', () => {
    // A real export: the table of contents opens an <li> it never closes.
    const { markdown } = confluenceHtmlToMarkdown("<div class='toc-macro rbtoc1'>\n<ul><li><a href='#a'>a</a></li>\n</ul>\n<li><a href='#b'>b</a>\n"
      + '<ul><li>c</li></ul>\n</div><h2>Date</h2><p>28 July</p>', 'T')
    expect(markdown).toBe('## Date\n\n28 July\n')
    expect(md('<p>one<p>two<ul><li>a<li>b</ul><table><tr><td>1<td>2</table>')).toBe('one\n\ntwo\n\n- a\n- b\n\n| 1 | 2 |\n|---|---|')
  })
})

describe('callouts and details', () => {
  const info = (body: string) => `<div class="confluence-information-macro confluence-information-macro-information">${body}</div>`
  const conf = (html: string) => confluenceHtmlToMarkdown(html, 'T')

  it('keeps `:::` in the body as text', () => {
    expect(conf(info('<p>:::</p><p>after</p>')).markdown).toBe(':::info\n\\:::\n\nafter\n:::\n')
  })

  it('closes a callout after the one inside it', () => {
    expect(conf(info(`<p>a</p>${info('<p>b</p>')}<p>c</p>`)).markdown).toBe('::::info\na\n\n:::info\nb\n:::\n\nc\n::::\n')
  })

  it('becomes a quote where a block cannot be read, and says so', () => {
    for (const html of [`<ul><li>${info('<p>b</p>')}</li></ul>`, info('<p>b</p><pre>:::\nx</pre>')]) {
      const { markdown, degraded } = conf(html)
      expect(markdown).toContain('> **Info**\n')
      expect(markdown).not.toContain(':::info')
      expect(degraded).toEqual([expect.objectContaining({ code: 'calloutBecameQuote', params: { count: 1 } })])
    }
  })

  it('writes <details> with its summary', () => {
    expect(md('<details><summary>More <b>here</b></summary><p>Body.</p></details>')).toBe(':::details[More here]\nBody.\n:::')
  })
})

describe('hostile input', () => {
  it('writes no script, handler or script URL, and no tag from text', () => {
    const { markdown } = convert('<script>alert(1)</script><p onclick="alert(2)">&lt;img src=x onerror=alert(3)&gt; '
      + '<a href="javascript:alert(4)">x</a><a href="java\tscript:alert(5)">y</a> [z](javascript:alert(6)) <a href="https://a/)[q](javascript:alert(7)">w</a></p>')
    expect(markdown).not.toMatch(/alert\((1|2|4|5)\)/)
    expect(markdown).toContain('\\<img src=x')
    const { links } = markdownFacts(markdown)
    expect(links).toHaveLength(1)
    expect(links[0]).toMatch(/^https:/)
  })

  it('survives very deep nesting, and keeps the text', () => {
    for (const tag of ['div', 'blockquote', 'b', 'span']) {
      expect(md(`${`<${tag}>`.repeat(3000)}deep${`</${tag}>`.repeat(3000)}`), tag).toContain('deep')
    }
    expect(md(`${'<ul><li>'.repeat(2000)}deep${'</li></ul>'.repeat(2000)}`)).toContain('deep')
  })
})

// ── Generated documents ──────────────────────────────────────────────────────

/** A document from every combination of containers and content, a few levels deep. */
function makeDocument(seed: number): string {
  let state = seed * 2654435761 >>> 0
  const next = (n: number) => { state = Math.imul(state ^ state >>> 15, 2246822519) + 0x9e3779b9 >>> 0; return ((state ^ state >>> 13) >>> 0) % n }
  let count = 0
  const word = () => `${['alpha', 'Beta:', 'x_y', '*star*', '日本語', '(note)', '1.', '#tag', '<tag>', 'a|b', '`tick`', '==', ':::', '$5', '[box]', '~~', '-', '&amp;', '“q”'][next(19)]!
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')}w${count++}`
  const inline = (depth: number): string => Array.from({ length: 1 + next(2) }, () => {
    const inner = depth > 0 ? inline(depth - 1) : word()
    const text = [inner, inner, `<b>${inner}</b>`, `<i>${inner}</i>`, `<s>${inner}</s>`, `<code>${inner}</code>`, `<span>${inner}</span>`,
      `<a href="https://e.example/${count}">${word()}</a>`, `${word()}<br>${inner}`, `<b> ${inner} </b>`, `<u>${inner}</u>`][next(11)]!
    return text + ['', ' ', ' ', '\n  '][next(4)]!
  }).join('')
  const block = (depth: number): string => {
    if (depth <= 0) return next(2) ? `<p>${inline(1)}</p>` : inline(2)
    const inner = () => Array.from({ length: 1 + next(2) }, () => block(depth - 1)).join(['', '\n'][next(2)]!)
    switch (next(12)) {
      case 0: return `<ul>${`<li>${inner()}</li>`}<li>${inline(1)}</li></ul>`
      case 1: return `<ol start="${next(12)}"><li>${inner()}</li><li>${inner()}</li></ol>`
      case 2: return `<table><tr><th>${inline(1)}</th></tr><tr><td>${inner()}</td><td>${inner()}</td></tr></table>`
      case 3: return `<table><caption>${word()}</caption><tr><td colspan="2">${inline(1)}</td></tr><tr><td rowspan="2">${word()}</td><td>${inner()}</td></tr><tr><td>${word()}</td></tr></table>`
      case 4: return `<blockquote>${inner()}</blockquote>`
      case 5: return `<div>${inner()}</div>`
      case 6: return `<pre>${word()}\n\n  ${word()}\n\`\`\`\n${word()}</pre>`
      case 7: return `<h${1 + next(6)}>${inline(1)}</h${1}>`.replace(/<h(\d)>(.*)<\/h1>$/s, '<h$1>$2</h$1>')
      case 8: return `<b>${inner()}</b>`
      case 9: return `<dl><dt>${word()}</dt><dd>${inner()}</dd></dl>`
      case 10: return `<ul><li>${word()}</li><ul><li>${inner()}</li></ul></ul>`
      default: return `<details><summary>${word()}</summary>${inner()}</details><hr>`
    }
  }
  return Array.from({ length: 1 + next(2) }, () => block(1 + next(3))).join('')
}

describe('no word is lost, joined or out of order', () => {
  // The marks a list or a callout is written with are not words of the source.
  const words = (list: readonly string[]) => list.filter((w) => !/^(-|\d+\.|\/|Details)$/.test(w))

  it('over documents generated from every nesting of blocks', { timeout: 60_000 }, () => {
    const failures: string[] = []
    for (let seed = 1; seed <= 500 && failures.length < 3; seed++) {
      const html = makeDocument(seed)
      const { markdown, degraded } = convert(html)
      const want = htmlFacts(html)
      const got = markdownFacts(markdown)
      const difference = firstDifference(words(want.words), words(got.words))
      if (difference) failures.push(`seed ${seed}: ${difference}\n${html}\n${markdown}`)
      if (want.links.length !== got.links.length) failures.push(`seed ${seed}: ${want.links.length} links, got ${got.links.length}\n${html}\n${markdown}`)
      if (/<td[^>]*>[^]*?<(ul|ol|pre|table)/.test(html) && /<t[dh][^>]*>(?:(?!<\/t[dh]>)[^])*<(ul|ol|pre|table)/.test(html)
        && !degraded.some((d) => d.code === 'tableCellFlattened')) failures.push(`seed ${seed}: a flattened cell was not reported`)
    }
    expect(failures.length, failures.join('\n\n')).toBe(0)
  })
})
