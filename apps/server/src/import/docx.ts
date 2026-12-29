// Converts Word (.docx) files to HTML with mammoth. The caller then sanitizes and converts the HTML
// like a single HTML file.
//  - The caller passes an archive it packed itself from parts unpacked under the import limits, never
//    the uploaded bytes, which could show mammoth other content than the limits were checked on.
//  - mammoth can burn CPU and memory on crafted input, so it runs in a Worker with a heap ceiling and
//    a timeout. Hitting either fails the import without taking down the request.
//  - `externalFileAccess: false` is passed explicitly in case the default ever changes.
// The worker is an inline CommonJS script so it works both from `dist/` and from TypeScript source
// under the test runner. It loads mammoth by an absolute path resolved here.
import { Worker } from 'node:worker_threads'
import { createRequire } from 'node:module'
import { readIntEnv } from '../env-number.js'

/** Raster formats an imported page can show. Anything else is reported and not uploaded. */
export const DOCX_IMAGE_EXT: Readonly<Record<string, string>> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp',
}

/** The `src` the worker gives an image it did not keep. The converter turns it into a placeholder. */
export const UNSUPPORTED_IMAGE_SRC = '#wks-docx-image-unsupported-'

export const docxTimeoutMs = (): number => readIntEnv('IMPORT_DOCX_TIMEOUT_MS', process.env.IMPORT_DOCX_TIMEOUT_MS, 60_000, { min: 0 })
export const docxMaxHeapMb = (): number => readIntEnv('IMPORT_DOCX_MAX_HEAP_MB', process.env.IMPORT_DOCX_MAX_HEAP_MB, 512, { min: 0 })

export interface DocxImage { index: number; contentType: string; ext: string | null; bytes: Uint8Array | null }
export interface DocxConversion { html: string; messages: { type: string; message: string }[]; images: DocxImage[] }

export type DocxFailure = 'unreadable' | 'timed_out'
export class DocxConversionError extends Error {
  constructor(readonly failure: DocxFailure, message: string) { super(message); this.name = 'DocxConversionError' }
}

const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const mammoth = require(workerData.mammothPath);
const images = [];
const keep = workerData.imageExt;
mammoth.convertToHtml({ buffer: Buffer.from(workerData.bytes.buffer, workerData.bytes.byteOffset, workerData.bytes.byteLength) }, {
  externalFileAccess: false,
  convertImage: mammoth.images.imgElement(function (image) {
    const index = images.length + 1;
    const contentType = String(image.contentType || '').toLowerCase();
    const ext = keep[contentType] || null;
    if (!ext) {
      images.push({ index: index, contentType: contentType, ext: null, bytes: null });
      return Promise.resolve({ src: workerData.unsupportedSrc + index });
    }
    return image.readAsArrayBuffer().then(function (buf) {
      images.push({ index: index, contentType: contentType, ext: ext, bytes: new Uint8Array(buf) });
      return { src: 'images/' + index + '.' + ext };
    });
  }),
}).then(function (result) {
  parentPort.postMessage({ ok: true, html: result.value, messages: result.messages.map(function (m) {
    return { type: String(m.type), message: String(m.message) };
  }), images: images });
}, function (err) {
  parentPort.postMessage({ ok: false, error: String((err && err.message) || err) });
});
`

const mammothPath = (): string => createRequire(import.meta.url).resolve('mammoth')

/** Number of conversion workers started. Tests use it to check bombs are rejected before mammoth runs. */
export const docxWorkerStats = { started: 0 }

/**
 * Convert DOCX bytes to HTML in a bounded worker. Resolves with the HTML, mammoth's messages and the
 * images found. Rejects with `DocxConversionError` ('unreadable', or 'timed_out' for time or heap limits).
 */
export function convertDocxInWorker(bytes: Uint8Array, opts: { timeoutMs?: number; maxHeapMb?: number } = {}): Promise<DocxConversion> {
  const timeoutMs = opts.timeoutMs ?? docxTimeoutMs()
  const maxHeapMb = opts.maxHeapMb ?? docxMaxHeapMb()
  return new Promise((resolve, reject) => {
    docxWorkerStats.started++
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { bytes, mammothPath: mammothPath(), imageExt: DOCX_IMAGE_EXT, unsupportedSrc: UNSUPPORTED_IMAGE_SRC },
      resourceLimits: { maxOldGenerationSizeMb: maxHeapMb, maxYoungGenerationSizeMb: Math.min(64, maxHeapMb) },
    })
    let settled = false
    const settle = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn()
      void worker.terminate()
    }
    const timer = setTimeout(() => settle(() => reject(new DocxConversionError('timed_out', `conversion exceeded ${timeoutMs} ms`))), timeoutMs)
    worker.once('message', (msg: { ok: true; html: string; messages: DocxConversion['messages']; images: DocxImage[] } | { ok: false; error: string }) => {
      settle(() => msg.ok
        ? resolve({ html: msg.html, messages: msg.messages, images: msg.images })
        : reject(new DocxConversionError('unreadable', msg.error)))
    })
    worker.once('error', (err: Error & { code?: string }) => {
      // ERR_WORKER_OUT_OF_MEMORY means the document is too heavy, same as a timeout.
      const failure: DocxFailure = err.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'timed_out' : 'unreadable'
      settle(() => reject(new DocxConversionError(failure, err.message)))
    })
    worker.once('exit', (code) => {
      settle(() => reject(new DocxConversionError('unreadable', `the conversion worker exited (${code})`)))
    })
  })
}
