// Renders the bundled email logo from the product mark. Run: `node scripts/render-email-mark.mjs`
//
// Email needs a raster: Gmail and Outlook do not render SVG images. The source is
// apps/web/public/favicon.svg (and logo.svg for the lockup), rendered unchanged at 96px tall (4x the
// 24px it is drawn at) on a transparent background. The app strokes the mark in `currentColor`, but a PNG
// has to pick one colour, so it uses the palette mid-tone #6e7781, which reads on both light and dark
// clients. A light/dark `<picture>` would not help because Gmail ignores it.
//
// The source SHAs are recorded below. email-branding.test.ts fails when the source changes and the
// raster was not re-rendered.
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const SOURCE = 'apps/web/public/favicon.svg'
export const OUTPUT = 'apps/web/public/icon-email.png'
export const STROKE = '#6e7781' // the palette mid-tone. See the note above before changing it
export const SIZE = 96
/** sha256 of SOURCE at the time OUTPUT was rendered. Mismatch = the mark moved, the mail logo did not. */
export const MARK_SHA = '5d59444196db5a3a86cc534fc07b0b65694df796cd7b26f9e6ca5c6164c810c3'
export const LOCKUP_SOURCE = 'apps/web/public/logo.svg'
export const LOCKUP_OUTPUT = 'apps/web/public/logo-email.png'
/** sha256 of LOCKUP_SOURCE at the time LOCKUP_OUTPUT was rendered. */
export const LOCKUP_SHA = 'f13c13fd8e74ad2b8137b52c62562951460c6f9a300d6a7dac06ff3cc42b3a07'

export const markSha = (repo = REPO) =>
  createHash('sha256').update(readFileSync(resolve(repo, SOURCE))).digest('hex')

// Rasterise one SVG at SIZE px tall, in the mid-tone, on a transparent background.
const render = (source, output) => {
  const svg = readFileSync(resolve(REPO, source), 'utf8')
    .replace(/width="(\d+)" height="(\d+)"/, (_, w, h) => `width="${Math.round((w * SIZE) / h)}" height="${SIZE}"`)
    .replace(/currentColor/g, STROKE)
  const tmp = resolve(REPO, 'apps/web/public/.email-mark.tmp.svg')
  writeFileSync(tmp, svg)
  try {
    // ImageMagick is a build-machine tool outside the product's dependencies, so this script is run by hand
    // and is left out of the build.
    execFileSync('convert', ['-background', 'none', tmp, '-strip', resolve(REPO, output)])
  } finally {
    unlinkSync(tmp)
  }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/^.*\/scripts/, 'scripts'))) {
  render(SOURCE, OUTPUT)
  render(LOCKUP_SOURCE, LOCKUP_OUTPUT)
  const lockupSha = createHash('sha256').update(readFileSync(resolve(REPO, LOCKUP_SOURCE))).digest('hex')
  console.log(`${OUTPUT} rendered from ${SOURCE} (${SIZE}px, ${STROKE}); MARK_SHA = ${markSha()}`)
  console.log(`${LOCKUP_OUTPUT} rendered from ${LOCKUP_SOURCE} (${SIZE}px tall, ${STROKE}); LOCKUP_SHA = ${lockupSha}`)
}
