#!/usr/bin/env node
// Checks the vendored web fonts under src/assets/fonts. The WOFF2 reader is self-contained (node:zlib
// Brotli only).
//
//   1. Every simple glyph carries OVERLAP_SIMPLE and every composite's first component carries
//      OVERLAP_COMPOUND (needed for correct rendering on macOS).
//   2. main.tsx and cjk-fonts.ts import no @fontsource CSS, and the families are devDependencies only.
//   3. Each family's local unicode-range values match upstream @fontsource byte for byte, matched by
//      referenced filename, with no ranges dropped.
//   4. Every family's LICENSE is committed.
//
// IBM Plex Sans JP and IBM Plex Mono ship renamed as "Wikistead Sans JP" and "Wikistead Code": the OFL
// reserves the name "Plex" and a subset is a Modified Version. For those, the vendored file set and
// hashes must match scripts/renamed-fonts.manifest.json and upstream, no output may equal its input, and
// no font file in the repository may contain "Plex" in its name table. The full regeneration check is
// `python3 -I scripts/patch-font-overlap-flags.py --check-renamed`.
//
// Unpatched fixtures in scripts/testdata must each read as unflagged, and every scan must find glyphs
// before its count is trusted.
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { brotliDecompressSync, inflateSync } from 'node:zlib'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const FONTS_DIR = join(root, 'src/assets/fonts')
const TESTDATA_DIR = join(root, 'scripts/testdata')
const MAIN_TSX = join(root, 'src/main.tsx')
const CJK_FONTS_TS = join(root, 'src/i18n/cjk-fonts.ts')
const PACKAGE_JSON = join(root, 'package.json')
const FONTSOURCE_ROOT = join(root, 'node_modules/@fontsource')

const OVERLAP_SIMPLE = 0x40 // glyf simple-glyph flag byte, bit 6
const OVERLAP_COMPOUND = 0x0400 // glyf composite-glyph component flags, bit 10
const WOFF2_OVERLAP_SIMPLE_BITMAP_FLAG = 0x0001 // transformed-glyf table header optionFlags bit 0

// {vendorDir: @fontsource package name}. Each has <vendorDir>/<vendorDir>.css and a LICENSE file.
const FONTSOURCE_FAMILIES = {
  inter: { pkg: 'inter', weights: [400, 500, 600, 700], license: 'LICENSE-Inter.txt' },
  'plus-jakarta-sans': { pkg: 'plus-jakarta-sans', weights: [600], license: 'LICENSE-PlusJakartaSans.txt' },
  // Fallback for rare kanji behind IBM Plex Sans JP; regular weight only.
  'noto-sans-jp': { pkg: 'noto-sans-jp', weights: [400], license: 'LICENSE-NotoSansJP.txt' },
  'noto-sans-sc': { pkg: 'noto-sans-sc', weights: [400, 500, 700], license: 'LICENSE-NotoSansSC.txt' },
  'noto-sans-kr': { pkg: 'noto-sans-kr', weights: [400, 500, 700], license: 'LICENSE-NotoSansKR.txt' },
}
const EXPECTED_FONTSOURCE_FILE_COUNT = 831 // 28+4+124+303+372 (Noto Sans JP is weight 400 only)

// Renamed IBM Plex families (see the header). Keyed by vendor dir.
const RENAMED_FAMILIES = {
  'wikistead-sans-jp': { pkg: 'ibm-plex-sans-jp', weights: [400, 500, 600, 700], license: 'LICENSE-WikisteadSansJP.txt', family: 'Wikistead Sans JP' },
  'wikistead-code': { pkg: 'ibm-plex-mono', weights: [400, 700], license: 'LICENSE-WikisteadCode.txt', family: 'Wikistead Code' },
}
const EXPECTED_RENAMED_FILE_COUNT = 502 // 4 x 123 (Sans JP) + 2 x 5 (Code)
const RENAMED_MANIFEST = join(root, 'scripts/renamed-fonts.manifest.json')
const RESERVED_NAME_RE = /plex/i
const RESERVED_NAME_PROBE = join(FONTSOURCE_ROOT, 'ibm-plex-mono/files/ibm-plex-mono-latin-400-normal.woff2')
const REPO_ROOT = join(root, '../..')
const renamedSourceName = (vendorDir, pkg, filename) => pkg + filename.slice(vendorDir.length)

// Brand-kit families patched in place. There is no upstream CSS to compare against.
const EXISTING_FILES = [
  'wikistead-mono-Regular.woff2',
  'wikistead-mono-Bold.woff2',
  'sarasa-fixed-j-Regular.woff2',
  'sarasa-fixed-j-Bold.woff2',
  'sarasa-fixed-k-Regular.woff2',
  'sarasa-fixed-k-Bold.woff2',
  'sarasa-fixed-sc-Regular.woff2',
  'sarasa-fixed-sc-Bold.woff2',
]

const FIXTURES = {
  inter: 'inter-latin-400-normal.unpatched.woff2',
  'plus-jakarta-sans': 'plus-jakarta-sans-cyrillic-ext-600-normal.unpatched.woff2',
  'noto-sans-jp': 'noto-sans-jp-latin-ext-400-normal.unpatched.woff2',
  'noto-sans-sc': 'noto-sans-sc-97-400-normal.unpatched.woff2',
  'noto-sans-kr': 'noto-sans-kr-latin-ext-400-normal.unpatched.woff2',
  'existing (wikistead-mono)': 'wikistead-mono-Regular.unpatched.woff2',
}

// ---- UIntBase128 (WOFF2 spec §5.1) ----
function readUIntBase128(buf, pos) {
  let value = 0
  let i = 0
  for (; i < 5; i++) {
    const b = buf[pos + i]
    if (i === 0 && b === 0x80) throw new Error('UIntBase128: leading byte is 0x80 (not shortest form)')
    if (value & 0xfe000000) throw new Error('UIntBase128: overflow')
    value = (value << 7) | (b & 0x7f)
    if ((b & 0x80) === 0) { i++; break }
  }
  return { value: value >>> 0, next: pos + i }
}

/**
 * Parse a WOFF2 file down to its decompressed, transformed `glyf` table, then read the per-glyph
 * OVERLAP_SIMPLE/OVERLAP_COMPOUND state.
 *
 * Returns { simpleTotal, simpleFlagged, compositeTotal, compositeFlagged }.
 */
function readOverlapFlags(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  // WOFF2 header: 48 bytes. numTables at offset 12 (u16).
  const numTables = view.getUint16(12)
  let pos = 48

  // Known-tag table (WOFF2 spec §6.2.1): index -> 4-byte tag. glyf is index 10.
  const KNOWN_TAGS = [
    'cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'cvt ', 'fpgm',
    'glyf', 'loca', 'prep', 'CFF ', 'VORG', 'EBDT', 'EBLC', 'gasp', 'hdmx', 'kern',
    'LTSH', 'PCLT', 'VDMX', 'vhea', 'vmtx', 'BASE', 'GDEF', 'GPOS', 'GSUB', 'EBSC',
    'JSTF', 'MATH', 'CBDT', 'CBLC', 'COLR', 'CPAL', 'SVG ', 'sbix', 'acnt', 'avar',
    'bdat', 'bloc', 'bsln', 'cvar', 'fdsc', 'feat', 'fmtx', 'fvar', 'gvar', 'hsty',
    'just', 'lcar', 'mort', 'morx', 'opbd', 'prop', 'trak', 'Zapf', 'Silf', 'Glat',
    'Gloc', 'Feat', 'Sill',
  ]

  let glyfEntry = null
  for (let t = 0; t < numTables; t++) {
    const flagByte = bytes[pos]
    pos += 1
    const tagIndex = flagByte & 0x3f
    const transformVersion = (flagByte >> 6) & 0x3
    let tag
    if (tagIndex === 0x3f) {
      tag = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3])
      pos += 4
    } else {
      tag = KNOWN_TAGS[tagIndex]
    }
    const orig = readUIntBase128(bytes, pos)
    pos = orig.next
    const origLength = orig.value
    const hasTransform = tag === 'glyf' || tag === 'loca' ? transformVersion === 0 : transformVersion !== 0
    let transformLength = origLength
    if (hasTransform) {
      const tl = readUIntBase128(bytes, pos)
      pos = tl.next
      transformLength = tl.value
    }
    if (tag === 'glyf') {
      glyfEntry = { transformVersion, hasTransform, transformLength }
    }
  }
  if (!glyfEntry) throw new Error('no glyf table entry found in WOFF2 directory')
  if (!glyfEntry.hasTransform) {
    throw new Error(
      `glyf table is untransformed (transformVersion=${glyfEntry.transformVersion}) — this reader ` +
        'only handles the transformed-glyf case; refusing to silently report 0 problems for a shape it cannot parse.',
    )
  }

  // One Brotli block follows the table directory with every table concatenated in directory order.
  // Walk the directory again to compute offsets.
  let pos2 = 48
  let glyfOffset = -1
  let glyfLength = -1
  let runningOffset = 0
  for (let t = 0; t < numTables; t++) {
    const flagByte = bytes[pos2]
    pos2 += 1
    const tagIndex = flagByte & 0x3f
    const transformVersion = (flagByte >> 6) & 0x3
    let tag
    if (tagIndex === 0x3f) {
      tag = String.fromCharCode(bytes[pos2], bytes[pos2 + 1], bytes[pos2 + 2], bytes[pos2 + 3])
      pos2 += 4
    } else {
      tag = KNOWN_TAGS[tagIndex]
    }
    const orig = readUIntBase128(bytes, pos2)
    pos2 = orig.next
    const origLength = orig.value
    const hasTransform = tag === 'glyf' || tag === 'loca' ? transformVersion === 0 : transformVersion !== 0
    let length = origLength
    if (hasTransform) {
      const tl = readUIntBase128(bytes, pos2)
      pos2 = tl.next
      length = tl.value
    }
    if (tag === 'glyf') {
      glyfOffset = runningOffset
      glyfLength = length
    }
    runningOffset += length
  }

  const compressed = bytes.subarray(pos2)
  const decompressed = brotliDecompressSync(compressed)
  const glyfBuf = decompressed.subarray(glyfOffset, glyfOffset + glyfLength)

  // Transformed glyf table header (WOFF2 spec §5.1): 36 bytes.
  const gv = new DataView(glyfBuf.buffer, glyfBuf.byteOffset, glyfBuf.byteLength)
  const optionFlags = gv.getUint16(2)
  const numGlyphs = gv.getUint16(4)
  const nContourStreamSize = gv.getUint32(8)
  const nPointsStreamSize = gv.getUint32(12)
  const flagStreamSize = gv.getUint32(16)
  const glyphStreamSize = gv.getUint32(20)
  const compositeStreamSize = gv.getUint32(24)
  const bboxStreamSize = gv.getUint32(28)
  const instructionStreamSize = gv.getUint32(32)

  let off = 36
  const nContourStream = glyfBuf.subarray(off, off + nContourStreamSize); off += nContourStreamSize
  off += nPointsStreamSize // not needed for overlap-flag reading
  off += flagStreamSize
  off += glyphStreamSize
  const compositeStream = glyfBuf.subarray(off, off + compositeStreamSize); off += compositeStreamSize
  off += bboxStreamSize
  off += instructionStreamSize

  const hasOverlapBitmap = (optionFlags & WOFF2_OVERLAP_SIMPLE_BITMAP_FLAG) !== 0
  let overlapBitmap = null
  if (hasOverlapBitmap) {
    const bitmapBytes = (numGlyphs + 7) >> 3
    overlapBitmap = glyfBuf.subarray(off, off + bitmapBytes)
  }

  let simpleTotal = 0
  let simpleFlagged = 0
  let compositeTotal = 0
  let compositeFlagged = 0
  let compositeCursor = 0

  const ncView = new DataView(nContourStream.buffer, nContourStream.byteOffset, nContourStream.byteLength)
  for (let i = 0; i < numGlyphs; i++) {
    const nContours = ncView.getInt16(i * 2)
    if (nContours === -1) {
      compositeTotal++
      let firstFlags = null
      let more = true
      while (more) {
        const flags = (compositeStream[compositeCursor] << 8) | compositeStream[compositeCursor + 1]
        if (firstFlags === null) firstFlags = flags
        compositeCursor += 2 // flags
        compositeCursor += 2 // glyphIndex
        const argsAreWords = (flags & 0x0001) !== 0
        compositeCursor += argsAreWords ? 4 : 2 // argument1/argument2
        if (flags & 0x0008) compositeCursor += 2 // WE_HAVE_A_SCALE
        else if (flags & 0x0040) compositeCursor += 4 // WE_HAVE_AN_X_AND_Y_SCALE
        else if (flags & 0x0080) compositeCursor += 8 // WE_HAVE_A_TWO_BY_TWO
        more = (flags & 0x0020) !== 0 // MORE_COMPONENTS
      }
      if (firstFlags !== null && (firstFlags & OVERLAP_COMPOUND) !== 0) compositeFlagged++
    } else if (nContours > 0) {
      simpleTotal++
      if (hasOverlapBitmap && (overlapBitmap[i >> 3] & (0x80 >> (i & 7))) !== 0) simpleFlagged++
    }
  }

  return { simpleTotal, simpleFlagged, compositeTotal, compositeFlagged }
}

function scanOneFile(path, label, problems) {
  const bytes = readFileSync(path)
  const { simpleTotal, simpleFlagged, compositeTotal, compositeFlagged } = readOverlapFlags(bytes)
  if (simpleTotal === 0 && compositeTotal === 0) {
    problems.push(`${label}: scanned 0 simple and 0 composite glyphs — refusing to trust a "0 problems" read of an empty/misread file.`)
    return
  }
  if (simpleFlagged !== simpleTotal) {
    problems.push(`${label}: ${simpleTotal - simpleFlagged}/${simpleTotal} simple glyph(s) missing OVERLAP_SIMPLE.`)
  }
  if (compositeFlagged !== compositeTotal) {
    problems.push(`${label}: ${compositeTotal - compositeFlagged}/${compositeTotal} composite glyph(s) missing OVERLAP_COMPOUND on their first component.`)
  }
  return { simpleTotal, simpleFlagged, compositeTotal, compositeFlagged }
}

const problems = []

// ---- 1. flag-bit assertions across all 1,079 @fontsource-derived vendored files ----
let fontsourceScanned = 0
let renamedFlagScanned = 0
for (const vendorDir of [...Object.keys(FONTSOURCE_FAMILIES), ...Object.keys(RENAMED_FAMILIES)]) {
  const dir = join(FONTS_DIR, vendorDir)
  const files = readdirSync(dir).filter((f) => f.endsWith('.woff2')).sort()
  let familySimpleTotal = 0, familySimpleFlagged = 0, familyCompositeTotal = 0, familyCompositeFlagged = 0
  for (const file of files) {
    const r = scanOneFile(join(dir, file), `${vendorDir}/${file}`, problems)
    if (r) {
      familySimpleTotal += r.simpleTotal; familySimpleFlagged += r.simpleFlagged
      familyCompositeTotal += r.compositeTotal; familyCompositeFlagged += r.compositeFlagged
    }
  }
  console.log(`${vendorDir}: scanned ${files.length} file(s), ${familySimpleTotal} simple glyph(s) (${familySimpleFlagged} flagged), ${familyCompositeTotal} composite glyph(s) (${familyCompositeFlagged} flagged).`)
  if (vendorDir in RENAMED_FAMILIES) renamedFlagScanned += files.length
  else fontsourceScanned += files.length
}
if (renamedFlagScanned !== EXPECTED_RENAMED_FILE_COUNT) {
  problems.push(`expected ${EXPECTED_RENAMED_FILE_COUNT} flag-scanned .woff2 files across the renamed families, found ${renamedFlagScanned}.`)
}
if (fontsourceScanned !== EXPECTED_FONTSOURCE_FILE_COUNT) {
  problems.push(`expected ${EXPECTED_FONTSOURCE_FILE_COUNT} vendored @fontsource-derived .woff2 files across the five families, found ${fontsourceScanned}.`)
}

// ---- 2. flag-bit assertions across the 8 existing vendored files (patched in place) ----
for (const file of EXISTING_FILES) {
  const path = join(FONTS_DIR, file)
  if (!statSync(path, { throwIfNoEntry: false })) {
    problems.push(`existing vendored font file missing: ${file}`)
    continue
  }
  scanOneFile(path, file, problems)
}
console.log(`existing vendored families: scanned ${EXISTING_FILES.length} file(s) (Wikistead Mono, Sarasa Fixed J/K/SC).`)

// ---- fixtures: each unpatched fixture must read as unflagged ----
for (const [label, filename] of Object.entries(FIXTURES)) {
  const path = join(TESTDATA_DIR, filename)
  const bytes = readFileSync(path)
  const result = readOverlapFlags(bytes)
  if (result.simpleTotal === 0) {
    problems.push(`negative fixture (${label}): scanned 0 simple glyphs — the fixture itself is empty/misread.`)
  } else if (result.simpleFlagged !== 0) {
    problems.push(`negative fixture (${label}): expected 0 flagged simple glyphs (deliberately unpatched), got ${result.simpleFlagged}/${result.simpleTotal} — the reader cannot distinguish patched from unpatched for this family.`)
  } else {
    console.log(`negative fixture OK (${label}) — fixture reads 0/${result.simpleTotal} flagged, as expected for an unpatched file.`)
  }
}

// ---- 1b. renamed families: R1 file set, R2 manifest hashes, R3 never the upstream bytes ----
const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')
const manifest = JSON.parse(readFileSync(RENAMED_MANIFEST, 'utf8'))
let renamedScanned = 0
for (const [vendorDir, { pkg, weights }] of Object.entries(RENAMED_FAMILIES)) {
  const dir = join(FONTS_DIR, vendorDir)
  const local = new Set(readdirSync(dir).filter((f) => f.endsWith('.woff2')))
  const expected = new Set()
  for (const weight of weights) {
    const css = readFileSync(join(FONTSOURCE_ROOT, pkg, `${weight}.css`), 'utf8')
    for (const m of css.matchAll(/src:\s*url\(\.\/files\/([^)]+\.woff2)\)\s*format\('woff2'\)/g)) {
      expected.add(vendorDir + m[1].slice(pkg.length))
    }
  }
  const entry = manifest.families?.[vendorDir]
  const recorded = entry?.files ?? {}
  if (!entry) problems.push(`${vendorDir}: no entry in scripts/renamed-fonts.manifest.json — re-run patch-font-overlap-flags.py --renamed-only.`)
  for (const f of expected) if (!local.has(f)) problems.push(`${vendorDir}: ${f} (from @fontsource/${pkg}) is not vendored.`)
  let pinned = 0
  for (const f of local) {
    if (!expected.has(f)) {
      problems.push(`${vendorDir}: ${f} is vendored but not referenced by any imported @fontsource/${pkg} weight.`)
      continue
    }
    const rec = recorded[f]
    if (!rec) {
      problems.push(`${vendorDir}/${f}: not in scripts/renamed-fonts.manifest.json — it was not written by the script.`)
      continue
    }
    if (rec.source !== renamedSourceName(vendorDir, pkg, f)) {
      problems.push(`${vendorDir}/${f}: manifest names source ${rec.source}, expected ${renamedSourceName(vendorDir, pkg, f)}.`)
      continue
    }
    const inSha = sha256(join(FONTSOURCE_ROOT, pkg, 'files', rec.source))
    const outSha = sha256(join(dir, f))
    if (inSha !== rec.sourceSha256) {
      problems.push(`${vendorDir}/${f}: node_modules/@fontsource/${pkg}/files/${rec.source} no longer matches the input it was generated from — re-run patch-font-overlap-flags.py --renamed-only.`)
      continue
    }
    if (outSha !== rec.outputSha256) {
      problems.push(`${vendorDir}/${f}: differs from the script's recorded output — vendored files are generated, never edited by hand.`)
      continue
    }
    if (inSha === outSha) {
      problems.push(`${vendorDir}/${f}: byte-identical to @fontsource's ${rec.source} — an unrenamed copy keeps the Reserved Font Name "Plex".`)
      continue
    }
    pinned++
  }
  for (const f of Object.keys(recorded)) if (!local.has(f)) problems.push(`${vendorDir}: manifest lists ${f}, which is not vendored.`)
  console.log(`${vendorDir}: ${pinned}/${local.size} renamed file(s) match the manifest (input = @fontsource/${pkg}, output = vendored, never the upstream bytes).`)
  renamedScanned += local.size
}
if (renamedScanned !== EXPECTED_RENAMED_FILE_COUNT) {
  problems.push(`expected ${EXPECTED_RENAMED_FILE_COUNT} renamed .woff2 files, found ${renamedScanned}.`)
}

// ---- 1c. R4 discovery: no font file anywhere in the repository names the reserved font "Plex" ----
function sfntTablesFromWoff2(bytes) {
  const KNOWN_TAGS = [
    'cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'cvt ', 'fpgm',
    'glyf', 'loca', 'prep', 'CFF ', 'VORG', 'EBDT', 'EBLC', 'gasp', 'hdmx', 'kern',
    'LTSH', 'PCLT', 'VDMX', 'vhea', 'vmtx', 'BASE', 'GDEF', 'GPOS', 'GSUB', 'EBSC',
    'JSTF', 'MATH', 'CBDT', 'CBLC', 'COLR', 'CPAL', 'SVG ', 'sbix', 'acnt', 'avar',
    'bdat', 'bloc', 'bsln', 'cvar', 'fdsc', 'feat', 'fmtx', 'fvar', 'gvar', 'hsty',
    'just', 'lcar', 'mort', 'morx', 'opbd', 'prop', 'trak', 'Zapf', 'Silf', 'Glat',
    'Gloc', 'Feat', 'Sill',
  ]
  const numTables = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(12)
  let pos = 48
  let running = 0
  const tables = new Map()
  for (let t = 0; t < numTables; t++) {
    const flagByte = bytes[pos++]
    const tagIndex = flagByte & 0x3f
    const transformVersion = (flagByte >> 6) & 0x3
    let tag
    if (tagIndex === 0x3f) { tag = String.fromCharCode(...bytes.subarray(pos, pos + 4)); pos += 4 } else tag = KNOWN_TAGS[tagIndex]
    const orig = readUIntBase128(bytes, pos); pos = orig.next
    const hasTransform = tag === 'glyf' || tag === 'loca' ? transformVersion === 0 : transformVersion !== 0
    let length = orig.value
    if (hasTransform) { const tl = readUIntBase128(bytes, pos); pos = tl.next; length = tl.value }
    tables.set(tag, { offset: running, length, transformed: hasTransform })
    running += length
  }
  const data = brotliDecompressSync(bytes.subarray(pos))
  return (tag) => {
    const e = tables.get(tag)
    if (!e) return null
    if (e.transformed) throw new Error(`${tag} table is transformed`)
    return data.subarray(e.offset, e.offset + e.length)
  }
}
function sfntTablesFromWoff(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const numTables = v.getUint16(12)
  const tables = new Map()
  for (let t = 0; t < numTables; t++) {
    const o = 44 + t * 20
    tables.set(String.fromCharCode(...bytes.subarray(o, o + 4)), { offset: v.getUint32(o + 4), comp: v.getUint32(o + 8), orig: v.getUint32(o + 12) })
  }
  return (tag) => {
    const e = tables.get(tag)
    if (!e) return null
    const raw = bytes.subarray(e.offset, e.offset + e.comp)
    return e.comp < e.orig ? inflateSync(raw) : raw
  }
}
function sfntTablesFromSfnt(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const numTables = v.getUint16(4)
  const tables = new Map()
  for (let t = 0; t < numTables; t++) {
    const o = 12 + t * 16
    tables.set(String.fromCharCode(...bytes.subarray(o, o + 4)), { offset: v.getUint32(o + 8), length: v.getUint32(o + 12) })
  }
  return (tag) => {
    const e = tables.get(tag)
    return e ? bytes.subarray(e.offset, e.offset + e.length) : null
  }
}
/** Every name-table record of a font file as { nameID, text }. Throws on a container it cannot read. */
function readNameRecords(path) {
  const bytes = readFileSync(path)
  const magic = String.fromCharCode(...bytes.subarray(0, 4))
  const table = magic === 'wOF2' ? sfntTablesFromWoff2(bytes)
    : magic === 'wOFF' ? sfntTablesFromWoff(bytes)
    : magic === 'OTTO' || magic === 'true' || bytes.readUInt32BE(0) === 0x00010000 ? sfntTablesFromSfnt(bytes)
    : null
  if (!table) throw new Error(`unrecognised font container (magic ${JSON.stringify(magic)})`)
  const name = table('name')
  if (!name) throw new Error('no name table')
  const nv = new DataView(name.buffer, name.byteOffset, name.byteLength)
  const count = nv.getUint16(2)
  const stringOffset = nv.getUint16(4)
  const records = []
  for (let i = 0; i < count; i++) {
    const o = 6 + i * 12
    const platformID = nv.getUint16(o)
    const nameID = nv.getUint16(o + 6)
    const length = nv.getUint16(o + 8)
    const offset = nv.getUint16(o + 10)
    const raw = name.subarray(stringOffset + offset, stringOffset + offset + length)
    let text
    if (platformID === 1) text = Buffer.from(raw).toString('latin1')
    else {
      text = ''
      for (let k = 0; k + 1 < raw.length; k += 2) text += String.fromCharCode((raw[k] << 8) | raw[k + 1])
    }
    records.push({ nameID, text })
  }
  return records
}

const FONT_FILE_RE = /\.(woff2|woff|ttf|otf|ttc|eot)$/i
// The image build (apps/web/Dockerfile) has no .git, so outside a checkout the scan walks the build
// context on disk. Either way nameScanned must cover at least the files already known above.
function walkFontFiles(dir, rel = '') {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue
    const childRel = rel ? `${rel}/${entry.name}` : entry.name
    if (entry.isDirectory()) out.push(...walkFontFiles(join(dir, entry.name), childRel))
    else if (entry.isFile() && FONT_FILE_RE.test(entry.name)) out.push(childRel)
  }
  return out
}
let discoveredBy = 'git ls-files, untracked included'
let listed
try {
  listed = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\0')
} catch {
  discoveredBy = 'no git checkout here (an image build), so a walk of the files on disk'
  listed = walkFontFiles(REPO_ROOT)
}
const repoFontFiles = listed
  .filter((f) => FONT_FILE_RE.test(f) && !f.split('/').includes('node_modules') && statSync(join(REPO_ROOT, f), { throwIfNoEntry: false }))
let nameScanned = 0
let familyNamesChecked = 0
for (const rel of repoFontFiles) {
  let records
  try {
    records = readNameRecords(join(REPO_ROOT, rel))
  } catch (e) {
    problems.push(`${rel}: could not read its name table (${e.message}) — a font the reserved-name scan cannot read fails the check, it is not skipped.`)
    continue
  }
  if (records.length === 0) {
    problems.push(`${rel}: name table has 0 records — refusing to trust an empty read.`)
    continue
  }
  nameScanned++
  for (const r of records) {
    if (RESERVED_NAME_RE.test(r.text)) problems.push(`${rel}: nameID ${r.nameID} names the reserved font name "Plex" (${JSON.stringify(r.text.slice(0, 80))}) — a Modified Version must be renamed (OFL-1.1 clause 3).`)
  }
  const m = rel.match(/^apps\/web\/src\/assets\/fonts\/([^/]+)\//)
  const renamed = m && RENAMED_FAMILIES[m[1]]
  if (renamed) {
    const fam = records.filter((r) => r.nameID === 1 || r.nameID === 16)
    if (fam.length === 0 || !fam.every((r) => r.text.startsWith(renamed.family))) {
      problems.push(`${rel}: family name (nameID 1/16) is ${JSON.stringify(fam.map((r) => r.text))}, expected it to start with ${JSON.stringify(renamed.family)}.`)
    } else familyNamesChecked++
  }
}
const knownVendored = fontsourceScanned + renamedScanned + EXISTING_FILES.length + Object.keys(FIXTURES).length
if (nameScanned < knownVendored) {
  problems.push(`reserved-name scan read ${nameScanned} font file(s) in the repository, fewer than the ${knownVendored} this script already knows are vendored — the discovery walk is broken.`)
}
if (familyNamesChecked !== EXPECTED_RENAMED_FILE_COUNT) {
  problems.push(`renamed family names confirmed in ${familyNamesChecked} file(s), expected ${EXPECTED_RENAMED_FILE_COUNT}.`)
}
console.log(`reserved-name scan: read the name table of ${nameScanned} font file(s) across the repository (${discoveredBy}); ${familyNamesChecked} renamed file(s) carry the new family names.`)
{
  const hits = readNameRecords(RESERVED_NAME_PROBE).filter((r) => RESERVED_NAME_RE.test(r.text)).length
  if (hits === 0) problems.push('reserved-name self-test: the reader found no "Plex" in an unrenamed @fontsource Plex file — the scan cannot fail.')
  else console.log(`reserved-name self-test OK — the reader finds "Plex" in ${hits} name record(s) of an unrenamed @fontsource file.`)
}

// ---- 3. wiring: main.tsx and cjk-fonts.ts must import no @fontsource/* CSS for any family ----
const mainTsx = readFileSync(MAIN_TSX, 'utf8')
const cjkFontsTs = readFileSync(CJK_FONTS_TS, 'utf8')
const staleImports = [...mainTsx.matchAll(/['"]@fontsource\/[^'"]+\.css['"]/g), ...cjkFontsTs.matchAll(/['"]@fontsource\/[^'"]+\.css['"]/g)]
if (staleImports.length) {
  for (const m of staleImports) problems.push(`stale @fontsource CSS import found: ${m[0]} — every family must be served only from its local, patched src/assets/fonts/<family>/ CSS.`)
} else {
  console.log('main.tsx / cjk-fonts.ts OK — no @fontsource/*.css import remains for any family.')
}

// ---- package.json: none of the five families may remain a runtime dependency ----
const pkgJson = JSON.parse(readFileSync(PACKAGE_JSON, 'utf8'))
for (const { pkg } of [...Object.values(FONTSOURCE_FAMILIES), ...Object.values(RENAMED_FAMILIES)]) {
  const name = `@fontsource/${pkg}`
  if (pkgJson.dependencies && name in pkgJson.dependencies) {
    problems.push(`package.json: ${name} is still in "dependencies" — it must move to "devDependencies" (build-time-only input to the vendoring script).`)
  }
  if (!pkgJson.devDependencies || !(name in pkgJson.devDependencies)) {
    problems.push(`package.json: ${name} is missing from "devDependencies".`)
  }
}
if (!problems.some((p) => p.startsWith('package.json:'))) {
  console.log('package.json OK — all seven @fontsource families are devDependencies-only.')
}

// ---- 4. unicode-range parity + LICENSE files, per @fontsource family ----
for (const [vendorDir, { pkg, weights, license }] of Object.entries({ ...FONTSOURCE_FAMILIES, ...RENAMED_FAMILIES })) {
  const upstreamName = (filename) => (vendorDir in RENAMED_FAMILIES ? renamedSourceName(vendorDir, pkg, filename) : filename)
  const dir = join(FONTS_DIR, vendorDir)
  const localCss = readFileSync(join(dir, `${vendorDir}.css`), 'utf8')
  const localBlocks = [...localCss.matchAll(/@font-face\s*\{([^}]*)\}/g)].map((m) => {
    const body = m[1]
    const weightM = body.match(/font-weight:\s*(\d+);/)
    const srcM = body.match(/src:\s*url\("\.\/([^"]+\.woff2)"\)/)
    const rangeM = body.match(/unicode-range:\s*([^;]+);/)
    return {
      weight: weightM ? Number(weightM[1]) : null,
      filename: srcM ? srcM[1] : null,
      range: rangeM ? rangeM[1].trim() : null,
    }
  })
  for (const b of localBlocks) {
    if (b.weight === null || b.filename === null || b.range === null) {
      problems.push(`${vendorDir}.css: an @font-face block is missing weight/src/unicode-range: ${JSON.stringify(b)}`)
    }
  }
  if (localBlocks.length === 0) {
    problems.push(`${vendorDir}.css: no parseable @font-face blocks found.`)
  }

  // Match each local block to upstream by the referenced filename, which works whether a family names
  // its ranges (`latin`) or numbers them (`0`, `1`, as Noto Sans JP/SC/KR do).
  const upstreamByWeight = {}
  for (const weight of weights) {
    const css = readFileSync(join(FONTSOURCE_ROOT, pkg, `${weight}.css`), 'utf8')
    const blocks = [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map((m) => {
      const body = m[1]
      const srcM = body.match(/src:\s*url\(\.\/files\/([^)]+\.woff2)\)\s*format\('woff2'\)/)
      const rangeM = body.match(/unicode-range:\s*([^;]+);/)
      return { filename: srcM ? srcM[1] : null, range: rangeM ? rangeM[1].trim() : null }
    })
    const byFilename = new Map()
    for (const b of blocks) if (b.filename) byFilename.set(b.filename, b.range)
    upstreamByWeight[weight] = byFilename
  }

  let matched = 0
  for (const local of localBlocks) {
    if (local.weight === null || local.filename === null) continue
    const upstream = upstreamByWeight[local.weight]
    if (!upstream) {
      problems.push(`${vendorDir}.css: font-weight:${local.weight} is not one of this family's imported weights (${weights.join(', ')}).`)
      continue
    }
    const upstreamRange = upstream.get(upstreamName(local.filename))
    if (upstreamRange === undefined) {
      problems.push(`${vendorDir}.css: font-weight:${local.weight} declaration's src (${local.filename}) has no matching block in node_modules/@fontsource/${pkg}/${local.weight}.css — filename/weight mismatch or a stale reference.`)
      continue
    }
    if (upstreamRange !== local.range) {
      problems.push(`${vendorDir}.css: font-weight:${local.weight} ${local.filename} unicode-range does not match upstream (local: ${local.range}; upstream: ${upstreamRange}).`)
      continue
    }
    matched++
  }
  // And every upstream block must also exist locally, so no range is dropped.
  let expectedTotal = 0
  for (const weight of weights) expectedTotal += upstreamByWeight[weight].size
  if (matched !== expectedTotal) {
    problems.push(`${vendorDir}.css: matched ${matched}/${expectedTotal} upstream @fontsource declarations — some upstream range/weight was dropped (Acceptance 8 requires exact parity, no ranges dropped).`)
  } else {
    console.log(`${vendorDir}.css: unicode-range parity OK — all ${matched} declarations match @fontsource/${pkg} byte-for-byte, no ranges dropped.`)
  }

  if (!statSync(join(dir, license), { throwIfNoEntry: false })) {
    problems.push(`${vendorDir}: LICENSE file missing (expected ${license}).`)
  }
}

if (problems.length) {
  console.error('check-font-overlap-flags: failed:')
  for (const p of problems) console.error('  ' + p)
  process.exit(1)
}
console.log(`check-font-overlap-flags OK — ${fontsourceScanned + renamedFlagScanned + EXISTING_FILES.length} vendored file(s) across 9 families fully flagged, ${renamedScanned} renamed file(s) matching the generation manifest, ${nameScanned} font file(s) free of the reserved name "Plex", wiring/devDependency/unicode-range parity confirmed, all 6 negative fixtures still read unflagged.`)
