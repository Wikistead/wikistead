// Builds small .docx files in memory so fixtures stay reviewable as text.
import { unzipSync, zipSync, strFromU8, strToU8 } from 'fflate'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export const run = (text: string, props = '') =>
  `<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ''}<w:t xml:space="preserve">${esc(text)}</w:t></w:r>`
export const para = (inner: string, pPr = '') => `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ''}${inner}</w:p>`
export const heading = (level: number, text: string) => para(run(text), `<w:pStyle w:val="Heading${level}"/>`)
export const listItem = (text: string, numId: number, level = 0) =>
  para(run(text), `<w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="${numId}"/></w:numPr>`)
export const table = (rows: string[][]) =>
  `<w:tbl>${rows.map((r) => `<w:tr>${r.map((c) => `<w:tc>${para(run(c))}</w:tc>`).join('')}</w:tr>`).join('')}</w:tbl>`
export const link = (rId: string, text: string) => `<w:hyperlink r:id="${rId}">${run(text)}</w:hyperlink>`
export const footnoteRef = (id: number) => `<w:r><w:footnoteReference w:id="${id}"/></w:r>`
/** An inline picture whose bytes are the relationship `rId`'s target. */
export const picture = (rId: string, name = 'pic') => `<w:r><w:drawing>
  <wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
    <wp:extent cx="9525" cy="9525"/><wp:docPr id="1" name="${name}" descr="${name}"/>
    <a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
      <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
        <pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
          <pic:nvPicPr><pic:cNvPr id="0" name="${name}"/><pic:cNvPicPr/></pic:nvPicPr>
          <pic:blipFill><a:blip r:embed="${rId}"/></pic:blipFill>
          <pic:spPr/>
        </pic:pic>
      </a:graphicData>
    </a:graphic>
  </wp:inline></w:drawing></w:r>`
/** A text box: Word's own container for floating text, which mammoth does not carry across. */
export const textBox = (text: string) => `<w:r><w:pict><v:shape xmlns:v="urn:schemas-microsoft-com:vml"><v:textbox><w:txbxContent>${para(run(text))}</w:txbxContent></v:textbox></v:shape></w:pict></w:r>`

export interface DocxSpec {
  body: string
  title?: string
  /** relationship id -> { target, type: 'image' | 'hyperlink', bytes for an image } */
  rels?: Record<string, { type: 'image'; target: string; bytes: Uint8Array } | { type: 'hyperlink'; target: string }>
  footnotes?: Record<number, string>
  /** extra raw parts, e.g. an oversized `word/document.xml` for a bomb */
  rawParts?: Record<string, Uint8Array>
}

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="${W}">${[1, 2, 3, 4, 5, 6].map((n) =>
  `<w:style w:type="paragraph" w:styleId="Heading${n}"><w:name w:val="heading ${n}"/></w:style>`).join('')}</w:styles>`

const NUMBERING = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="${W}">
  <w:abstractNum w:abstractNumId="0">
    <w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl><w:lvl w:ilvl="1"><w:numFmt w:val="bullet"/></w:lvl>
  </w:abstractNum>
  <w:abstractNum w:abstractNumId="1">
    <w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl><w:lvl w:ilvl="1"><w:numFmt w:val="decimal"/></w:lvl>
  </w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
  <w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
</w:numbering>`

export function buildDocx(spec: DocxSpec): Uint8Array {
  const rels = spec.rels ?? {}
  const relXml = Object.entries(rels).map(([id, r]) => r.type === 'image'
    ? `<Relationship Id="${id}" Type="${R}/image" Target="${r.target}"/>`
    : `<Relationship Id="${id}" Type="${R}/hyperlink" Target="${esc(r.target)}" TargetMode="External"/>`).join('')
  const footnotes = spec.footnotes
    ? `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:footnotes xmlns:w="${W}">${Object.entries(spec.footnotes)
      .map(([id, t]) => `<w:footnote w:id="${id}">${para(run(t))}</w:footnote>`).join('')}</w:footnotes>`
    : null
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Default Extension="emf" ContentType="image/x-emf"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`),
    '_rels/.rels': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
</Relationships>`),
    'word/_rels/document.xml.rels': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdStyles" Type="${R}/styles" Target="styles.xml"/>
  <Relationship Id="rIdNumbering" Type="${R}/numbering" Target="numbering.xml"/>
  ${footnotes ? `<Relationship Id="rIdFootnotes" Type="${R}/footnotes" Target="footnotes.xml"/>` : ''}
  ${relXml}
</Relationships>`),
    'word/document.xml': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>${spec.body}</w:body></w:document>`),
    'word/styles.xml': strToU8(STYLES),
    'word/numbering.xml': strToU8(NUMBERING),
    'docProps/core.xml': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">${spec.title != null ? `<dc:title>${esc(spec.title)}</dc:title>` : ''}</cp:coreProperties>`),
  }
  if (footnotes) files['word/footnotes.xml'] = strToU8(footnotes)
  for (const r of Object.values(rels)) if (r.type === 'image') files[`word/${r.target}`] = r.bytes
  Object.assign(files, spec.rawParts ?? {})
  return zipSync(files)
}

/**
 * A file whose ZIP directory and whose entries read in order disagree about `word/document.xml`: read in
 * order it is `shown`, through the directory it is `hidden`, which sits inside another, stored entry.
 */
export function docxWithTwoBodies(shown: string, hidden: string): Uint8Array {
  const NAME = 'word/document.xml'
  const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength)
  const record = (zip: Uint8Array) => {
    const v = view(zip)
    for (let at = v.getUint32(zip.length - 6, true); v.getUint32(at, true) === 0x02014b50;) {
      const length = 46 + v.getUint16(at + 28, true) + v.getUint16(at + 30, true) + v.getUint16(at + 32, true)
      if (strFromU8(zip.subarray(at + 46, at + 46 + v.getUint16(at + 28, true))) === NAME) return { at, length }
      at += length
    }
    throw new Error(`${NAME} is not in the directory`)
  }
  const other = unzipSync(buildDocx({ body: hidden }))[NAME]!
  const inner = zipSync({ [NAME]: other })
  const outer = zipSync({ ...unzipSync(buildDocx({ body: shown })), 'word/pad.bin': [inner, { level: 0 }] })
  const start = Buffer.from(outer).indexOf(Buffer.from(inner))
  const from = record(inner)
  const to = record(outer)
  outer.set(inner.subarray(from.at, from.at + from.length), to.at)
  view(outer).setUint32(to.at + 42, start, true)
  return outer
}

export const PNG_1PX = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'))
/** EMF by name and content type only. The format is refused without being read. */
export const EMF_BYTES = new Uint8Array([0x01, 0x00, 0x00, 0x00, 0x6c, 0x00, 0x00, 0x00])
