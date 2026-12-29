// Parsing single Markdown, HTML and Word files with `prepareAnyImport`: detection by content (the name
// breaks ties), the IR each produces, HTML sanitizing, Word conversion, and bomb, corrupt and timeout
// handling. Routes, authz and stored bodies are in single-file-import-route.test.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import http from 'node:http'
import https from 'node:https'
import { unzipSync, zipSync, strFromU8, strToU8 } from 'fflate'
import { prepareImport, ImportTooLargeError, IMPORT_MAX_ENTRY_BYTES } from '../import/index.js'
import { prepareAnyImport, sniffImportFile, ImportFileError, importMaxTextFileBytes, importMaxDocxBytes } from '../import/file-import.js'
import { docxWorkerStats } from '../import/docx.js'
import { buildDocx, heading, para, run, listItem, table, link, footnoteRef, picture, textBox, docxWithTwoBodies, PNG_1PX, EMF_BYTES } from './helpers/docx-fixture.js'

const OLE = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0])
const fileCode = async (p: Promise<unknown>) => {
  try { await p } catch (e) { return e instanceof ImportFileError ? e.code : `other:${(e as Error).name}` }
  return 'resolved'
}

describe('file type detection', () => {
  const plainDocx = buildDocx({ body: para(run('hello')) })
  it('detects a DOCX named .zip', () => {
    expect(sniffImportFile(plainDocx, 'export.zip')).toBe('docx')
    expect(sniffImportFile(plainDocx, null)).toBe('docx')
  })
  it('treats a ZIP named .docx without word/document.xml as an archive', () => {
    expect(sniffImportFile(zipSync({ 'a.md': strToU8('# a') }), 'report.docx')).toBe('zip')
  })
  it('refuses a legacy .doc (OLE header) with its own code', () => {
    expect(() => sniffImportFile(OLE, 'old.doc')).toThrow(expect.objectContaining({ code: 'legacy_doc' }))
    expect(() => sniffImportFile(OLE, 'renamed.docx')).toThrow(expect.objectContaining({ code: 'legacy_doc' }))
  })
  it('reports binary .md as not UTF-8 and other binaries as unsupported', () => {
    expect(() => sniffImportFile(PNG_1PX, 'notes.md')).toThrow(expect.objectContaining({ code: 'not_utf8' }))
    expect(() => sniffImportFile(strToU8('a\u0000b'), 'notes.md')).toThrow(expect.objectContaining({ code: 'not_utf8' }))
    expect(() => sniffImportFile(PNG_1PX, 'photo.png')).toThrow(expect.objectContaining({ code: 'unsupported_type' }))
  })
  it('detects Markdown by name and HTML by name or doctype', () => {
    expect(sniffImportFile(strToU8('# hi'), 'a.md')).toBe('markdown')
    expect(sniffImportFile(strToU8('plain'), 'a.txt')).toBe('markdown')
    expect(sniffImportFile(strToU8('<p>x</p>'), 'a.htm')).toBe('html')
    expect(sniffImportFile(strToU8('﻿  <!DOCTYPE html><p>x</p>'), 'saved')).toBe('html')
    expect(() => sniffImportFile(strToU8('a,b\n1,2'), 'table.csv')).toThrow(expect.objectContaining({ code: 'unsupported_type' }))
  })
})

describe('markdown', () => {
  it('produces the same page as the file inside a ZIP', async () => {
    const body = strToU8('# Notes\n\nSee [[Other]] and <b>raw</b>.\n\n- a\n- b\n')
    const single = await prepareAnyImport(body, 'Field notes.md')
    const zipped = prepareImport(zipSync({ 'Field notes.md': body }))
    expect(single.sourceKind).toBe('file-md')
    expect(single.nodeCount).toBe(1)
    expect(single.ir.roots[0]!.markdown).toBe(zipped.ir.roots[0]!.markdown)
    expect(single.ir.roots[0]!.title).toBe(zipped.ir.roots[0]!.title)
    expect(single.ir.roots[0]!.title).toBe('Field notes')
  })
})

describe('HTML', () => {
  let fetchSpy: ReturnType<typeof vi.fn>
  let spies: { mockRestore(): void }[] = []
  const saved = globalThis.fetch
  beforeEach(() => {
    // The server never fetches remote images, so any outbound request fails the test.
    fetchSpy = vi.fn(() => { throw new Error('the importer made an outbound request') })
    globalThis.fetch = fetchSpy as unknown as typeof fetch
    spies = [
      vi.spyOn(http, 'request').mockImplementation(() => { throw new Error('outbound http.request') }),
      vi.spyOn(https, 'request').mockImplementation(() => { throw new Error('outbound https.request') }),
      vi.spyOn(http, 'get').mockImplementation(() => { throw new Error('outbound http.get') }),
      vi.spyOn(https, 'get').mockImplementation(() => { throw new Error('outbound https.get') }),
    ]
  })
  // Only these spies are restored because nothing else in this file is mocked.
  afterEach(() => { globalThis.fetch = saved; for (const s of spies) s.mockRestore() })

  const HOSTILE = `<!doctype html><html><head><title>t</title><style>body{color:red}</style></head><body>
    <h1 onclick="alert(1)">Title</h1>
    <script>alert('script')</script>
    <p style="color:red">Para <img src=x onerror="alert('img')"> <a href="javascript:alert('href')">bad link</a> <a href="https://ok.example/">good link</a></p>
    <svg onload="alert('svg')"><circle r="5"/></svg>
    <img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" alt="svgdata">
    <img src="data:image/png;base64,${Buffer.from(PNG_1PX).toString('base64')}" alt="dot">
    <img src="https://cdn.example/remote.png" alt="remote">
    <img src="local/pic.png" alt="local">
    <video src="https://cdn.example/v.mp4">caption text</video>
  </body></html>`

  it('strips scripts, handlers, javascript URLs, SVG and styles', async () => {
    const p = await prepareAnyImport(strToU8(HOSTILE), 'page.html')
    const md = p.ir.roots[0]!.markdown
    expect(p.sourceKind).toBe('file-html')
    for (const bad of ['alert(1)', "alert('script')", "alert('img')", "alert('href')", "alert('svg')", 'javascript:', '<svg', 'onerror', 'onload', 'onclick', 'style=', 'color:red', 'data:image/svg']) {
      expect(md, `${bad} should be removed`).not.toContain(bad)
    }
    expect(md, 'no HTML tags expected').not.toMatch(/(^|[^\\])<[a-z]/i)
    expect(md).toContain('# Title')
    expect(md).toContain('[good link](https://ok.example/)')
  })

  it('escapes tag-like text', async () => {
    const p = await prepareAnyImport(strToU8('<p>&lt;b onmouseover=x&gt;</p>'), 'a.html')
    expect(p.ir.roots[0]!.markdown.trim()).toBe('\\<b onmouseover=x>')
  })

  it('stores data images as attachments and reports remote ones without fetching', async () => {
    const p = await prepareAnyImport(strToU8(HOSTILE), 'page.html')
    const node = p.ir.roots[0]!
    expect(node.attachments.map((a) => a.relPath)).toEqual(['images/1.png'])
    expect(Buffer.from(node.attachments[0]!.bytes).equals(Buffer.from(PNG_1PX))).toBe(true)
    expect(node.markdown).toContain('![dot](images/1.png)')
    expect(node.markdown).toContain('![remote](https://cdn.example/remote.png)')
    const codes = p.extraDegradations.map((d) => `${d.code}:${d.detail}`)
    expect(codes).toContain('remoteImageKept:https://cdn.example/remote.png')
    expect(codes).toContain('attachmentLinkMissing:pic.png')
    expect(codes).toContain('htmlElementFlattened:video')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('uses the file name as the title', async () => {
    const p = await prepareAnyImport(strToU8('<p>x</p>'), 'Release-2024.html')
    expect(p.ir.roots[0]!.title).toBe('Release-2024')
  })
})

describe('DOCX', () => {
  const rich = () => buildDocx({
    title: 'Quarterly plan',
    body: [
      heading(1, 'Plan'), heading(2, 'Goals'),
      para(run('Bold', '<w:b/>') + run(' and ') + run('italic', '<w:i/>') + run(' and ') + link('rIdL', 'a link') + footnoteRef(1)),
      listItem('one', 1), listItem('nested', 1, 1), listItem('two', 1), listItem('first', 2), listItem('second', 2),
      table([['A', 'B'], ['1', '2']]),
      para(picture('rIdImg')), para(picture('rIdEmf', 'emf')), para(textBox('floating text')),
      para(run('<script>alert(1)</script>')),
      para(run('styled'), '<w:pStyle w:val="FancyCustom"/>'),
    ].join(''),
    rels: {
      rIdL: { type: 'hyperlink', target: 'https://example.com/x' },
      rIdImg: { type: 'image', target: 'media/image1.png', bytes: PNG_1PX },
      rIdEmf: { type: 'image', target: 'media/image2.emf', bytes: EMF_BYTES },
    },
    footnotes: { 1: 'A footnote.' },
  })

  it('converts headings, lists, tables, marks, links, footnotes and images', async () => {
    const started = docxWorkerStats.started
    const p = await prepareAnyImport(rich(), 'plan.docx')
    const node = p.ir.roots[0]!
    expect(docxWorkerStats.started, 'should run in a worker').toBe(started + 1)
    expect(p.sourceKind).toBe('file-docx')
    expect(node.title, 'dc:title should be the title').toBe('Quarterly plan')
    const md = node.markdown
    expect(md).toContain('# Plan\n\n## Goals')
    expect(md).toContain('**Bold** and *italic* and [a link](https://example.com/x)')
    expect(md).toContain('- one\n  - nested\n- two')
    expect(md).toContain('1. first\n2. second')
    expect(md).toContain('| A | B |\n|---|---|\n| 1 | 2 |')
    expect(md).toContain('![pic](images/1.png)')
    expect(md).toMatch(/1\. A footnote\./)
    expect(md, 'text box content expected').toContain('floating text')
    expect(md, 'tag-like text should be escaped').toContain('\\<script>alert(1)\\</script>')
    expect(node.attachments.map((a) => a.relPath)).toEqual(['images/1.png'])
  })

  it('reports EMF images and unknown styles', async () => {
    const p = await prepareAnyImport(rich(), 'plan.docx')
    const md = p.ir.roots[0]!.markdown
    expect(md).toContain('\\[image not imported: image/x-emf]')
    const byCode = (c: string) => p.extraDegradations.filter((d) => d.code === c)
    expect(byCode('docxImageUnsupported').map((d) => d.detail)).toEqual(['image/x-emf'])
    expect(byCode('docxContentDropped').map((d) => d.params?.kind)).toContain('paragraph style')
    // The EMF is reported once, even though mammoth also warns about it.
    expect(p.extraDegradations.filter((d) => /x-emf/.test(d.detail ?? ''))).toHaveLength(1)
  })

  it('names comments, page headers and page footers, which are not part of the text', async () => {
    const part = (tag: string, inner: string) => strToU8(`<w:${tag} xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${inner}</w:${tag}>`)
    const kinds = async (rawParts: Record<string, Uint8Array>) =>
      (await prepareAnyImport(buildDocx({ body: para(run('x')), rawParts }), 'a.docx')).extraDegradations.map((d) => d.params?.kind)
    expect(await kinds({
      'word/comments.xml': part('comments', `<w:comment w:id="0">${para(run('Is this right?'))}</w:comment>`),
      'word/header1.xml': part('hdr', para(run('Confidential'))),
      'word/footer1.xml': part('ftr', para(run('ACME Ltd'))),
    })).toEqual(['comments', 'page header', 'page footer'])
    expect(await kinds({ 'word/comments.xml': part('comments', ''), 'word/footer1.xml': part('ftr', para(run('2'))) })).toEqual([])
  })

  it('uses the file name when there is no dc:title', async () => {
    const p = await prepareAnyImport(buildDocx({ body: para(run('x')) }), 'Minutes-3.docx')
    expect(p.ir.roots[0]!.title).toBe('Minutes-3')
  })

  it('stops a DOCX bomb at the unzip cap before mammoth runs', async () => {
    const huge = new Uint8Array(IMPORT_MAX_ENTRY_BYTES + 1024).fill(0x20)
    const bomb = buildDocx({ body: para(run('x')), rawParts: { 'word/document.xml': huge } })
    expect(bomb.length, 'bomb should be small').toBeLessThan(importMaxDocxBytes())
    const started = docxWorkerStats.started
    await expect(prepareAnyImport(bomb, 'bomb.docx')).rejects.toBeInstanceOf(ImportTooLargeError)
    expect(docxWorkerStats.started, 'mammoth should not run').toBe(started)
  })

  it('converts the parts that were checked, not what another reader finds in the file', async () => {
    const crafted = docxWithTwoBodies(para(run('checked text')), para(run('unchecked text')))
    expect(strFromU8(unzipSync(crafted)['word/document.xml']!), 'the directory should lead elsewhere').toContain('unchecked text')
    const md = (await prepareAnyImport(crafted, 'crafted.docx')).ir.roots[0]!.markdown
    expect(md).toContain('checked text')
    expect(md).not.toContain('unchecked text')
  })

  it('refuses a corrupt DOCX as unreadable', async () => {
    const corrupt = buildDocx({ body: '', rawParts: { 'word/document.xml': strToU8('<w:document><<<not xml') } })
    expect(await fileCode(prepareAnyImport(corrupt, 'broken.docx'))).toBe('docx_unreadable')
  })

  it('refuses a conversion that exceeds the time limit', async () => {
    const saved = process.env.IMPORT_DOCX_TIMEOUT_MS
    process.env.IMPORT_DOCX_TIMEOUT_MS = '1'
    try {
      expect(await fileCode(prepareAnyImport(rich(), 'slow.docx'))).toBe('conversion_timed_out')
    } finally {
      if (saved === undefined) delete process.env.IMPORT_DOCX_TIMEOUT_MS; else process.env.IMPORT_DOCX_TIMEOUT_MS = saved
    }
  })
})

describe('size limits', () => {
  it('defaults to 10 MiB for Markdown and HTML and 50 MiB for DOCX', () => {
    expect(importMaxTextFileBytes()).toBe(10 * 1024 * 1024)
    expect(importMaxDocxBytes()).toBe(50 * 1024 * 1024)
  })
  it('returns file_too_large one byte over the text limit', async () => {
    const over = new Uint8Array(importMaxTextFileBytes() + 1).fill(0x61)
    const err = await prepareAnyImport(over, 'big.md').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ImportFileError)
    expect(err).toMatchObject({ code: 'file_too_large', status: 413, limitBytes: importMaxTextFileBytes() })
    const atLimit = new Uint8Array(importMaxTextFileBytes()).fill(0x61)
    await expect(prepareAnyImport(atLimit, 'ok.md')).resolves.toMatchObject({ nodeCount: 1 })
  })
})
