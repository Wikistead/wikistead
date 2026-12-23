// Validates an importer's `wks/import.result` payload and packs it into the regular export layout
// (`<dir>/index.md`, `<dir>/images/<name>`, a JSON manifest). Any fault rejects the whole payload.
// The archive goes through the normal import route as the importing member, so all the usual
// permission checks, size limits and sanitisation apply. The ZIP is written uncompressed.

export interface ImportedAttachment {
  readonly name: string;
  readonly bytes: Uint8Array;
}

export interface ImportedPage {
  /** Slash-separated hierarchy label, e.g. "Guides/Setup". Never used as a filesystem path by the host. */
  readonly path: string;
  readonly title: string;
  readonly markdown: string;
  readonly attachments: readonly ImportedAttachment[];
}

export interface ImportResultLimits {
  /** Total decoded bytes (Markdown and attachments) the payload may carry. */
  readonly maxBytes: number;
  readonly maxPages?: number;
}

export const IMPORT_RESULT_MAX_PAGES = 5000;
const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,99}$/;
const ATTACHMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const MAX_DEPTH = 20;
const MAX_TITLE = 500;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_INDEX = (() => {
  const t = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64.length; i++) t[B64.charCodeAt(i)] = i;
  return t;
})();

/** Strict base64 (standard alphabet, padded). Null on anything else. */
export function decodeBase64(s: string): Uint8Array | null {
  if (s.length % 4 !== 0) return null;
  const pad = s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0;
  const out = new Uint8Array((s.length / 4) * 3 - pad);
  let o = 0;
  for (let i = 0; i < s.length; i += 4) {
    const q: number[] = [];
    for (let j = 0; j < 4; j++) {
      const c = s.charCodeAt(i + j);
      if (c === 61 /* = */ && i + j >= s.length - pad) { q.push(0); continue; }
      const v = c < 128 ? B64_INDEX[c]! : -1;
      if (v < 0) return null;
      q.push(v);
    }
    const n = (q[0]! << 18) | (q[1]! << 12) | (q[2]! << 6) | q[3]!;
    if (o < out.length) out[o++] = (n >> 16) & 255;
    if (o < out.length) out[o++] = (n >> 8) & 255;
    if (o < out.length) out[o++] = n & 255;
  }
  return out;
}

export function encodeUtf8(s: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    let c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) { c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00); i++; }
    }
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return Uint8Array.from(out);
}

export type ImportResultVerdict = { ok: true; pages: ImportedPage[] } | { ok: false; reason: string };

/** Check an importer's `wks/import.result` params. Any fault refuses the whole payload. */
export function parseImportResult(params: unknown, limits: ImportResultLimits): ImportResultVerdict {
  const refuse = (reason: string): ImportResultVerdict => ({ ok: false, reason });
  if (!isObj(params) || !Array.isArray(params.pages)) return refuse("pages must be an array");
  const maxPages = limits.maxPages ?? IMPORT_RESULT_MAX_PAGES;
  if (params.pages.length === 0) return refuse("no pages");
  if (params.pages.length > maxPages) return refuse(`more than ${maxPages} pages`);
  const seen = new Set<string>();
  const pages: ImportedPage[] = [];
  let total = 0;
  for (const raw of params.pages) {
    if (!isObj(raw)) return refuse("a page must be an object");
    for (const k of Object.keys(raw)) if (!["path", "title", "markdown", "attachments"].includes(k)) return refuse(`unknown page field ${k}`);
    const { path, title, markdown } = raw;
    if (typeof path !== "string" || typeof title !== "string" || typeof markdown !== "string") return refuse("path, title and markdown must be strings");
    const segs = path.split("/");
    if (segs.length > MAX_DEPTH || !segs.every((s) => SEGMENT_RE.test(s) && s !== "images" && !/\.\.|\.$/.test(s))) return refuse(`bad page path ${JSON.stringify(path.slice(0, 120))}`);
    if (seen.has(path.toLowerCase())) return refuse(`duplicate page path ${JSON.stringify(path.slice(0, 120))}`);
    seen.add(path.toLowerCase());
    if (title.length === 0 || title.length > MAX_TITLE || /[\u0000-\u001f]/.test(title)) return refuse("bad title");
    total += encodeUtf8(markdown).length;
    const attachments: ImportedAttachment[] = [];
    if (raw.attachments !== undefined) {
      if (!Array.isArray(raw.attachments)) return refuse("attachments must be an array");
      const names = new Set<string>();
      for (const a of raw.attachments) {
        if (!isObj(a) || typeof a.name !== "string" || typeof a.base64 !== "string") return refuse("an attachment needs name and base64");
        if (!ATTACHMENT_RE.test(a.name) || a.name.includes("..")) return refuse(`bad attachment name ${JSON.stringify(a.name.slice(0, 120))}`);
        if (names.has(a.name.toLowerCase())) return refuse("duplicate attachment name");
        names.add(a.name.toLowerCase());
        const bytes = decodeBase64(a.base64);
        if (!bytes) return refuse("attachment is not base64");
        total += bytes.length;
        attachments.push({ name: a.name, bytes });
      }
    }
    if (total > limits.maxBytes) return refuse("the import is larger than the importer's limit");
    pages.push({ path, title, markdown, attachments });
  }
  return { ok: true, pages };
}

// ── stored ZIP writer ─────────────────────────────────────────────────────────────────────────────
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]!) & 255]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zipStore(entries: readonly { name: string; data: Uint8Array }[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const u16 = (v: DataView, at: number, n: number) => v.setUint16(at, n, true);
  const u32 = (v: DataView, at: number, n: number) => v.setUint32(at, n >>> 0, true);
  for (const e of entries) {
    const name = encodeUtf8(e.name);
    const crc = crc32(e.data);
    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    u32(lv, 0, 0x04034b50); u16(lv, 4, 20); u16(lv, 6, 0x0800); u16(lv, 8, 0); u16(lv, 10, 0); u16(lv, 12, 0x21);
    u32(lv, 14, crc); u32(lv, 18, e.data.length); u32(lv, 22, e.data.length); u16(lv, 26, name.length); u16(lv, 28, 0);
    local.set(name, 30);
    const cen = new Uint8Array(46 + name.length);
    const cv = new DataView(cen.buffer);
    u32(cv, 0, 0x02014b50); u16(cv, 4, 20); u16(cv, 6, 20); u16(cv, 8, 0x0800); u16(cv, 10, 0); u16(cv, 12, 0); u16(cv, 14, 0x21);
    u32(cv, 16, crc); u32(cv, 20, e.data.length); u32(cv, 24, e.data.length); u16(cv, 28, name.length);
    u16(cv, 30, 0); u16(cv, 32, 0); u16(cv, 34, 0); u16(cv, 36, 0); u32(cv, 38, 0); u32(cv, 42, offset);
    cen.set(name, 46);
    chunks.push(local, e.data);
    central.push(cen);
    offset += local.length + e.data.length;
  }
  const cenSize = central.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  u32(ev, 0, 0x06054b50); u16(ev, 4, 0); u16(ev, 6, 0); u16(ev, 8, entries.length); u16(ev, 10, entries.length);
  u32(ev, 12, cenSize); u32(ev, 16, offset); u16(ev, 20, 0);
  const all = [...chunks, ...central, end];
  const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of all) { out.set(c, at); at += c.length; }
  return out;
}

/**
 * Pack checked pages into the product's own export layout. Directories are the checked page paths
 * (parseImportResult already refused case-insensitive duplicates). Titles come from the manifest, never
 * from the directory name.
 */
export function buildImportArchive(pages: readonly ImportedPage[]): Uint8Array {
  const entries: { name: string; data: Uint8Array }[] = [];
  const manifest = { formatVersion: 1, pages: [] as { oldId: string; dir: string; title: string; published: boolean }[] };
  pages.forEach((p, i) => {
    const dir = p.path;
    manifest.pages.push({ oldId: `ext-${i}`, dir, title: p.title, published: true });
    entries.push({ name: `${dir}/index.md`, data: encodeUtf8(p.markdown) });
    for (const a of p.attachments) entries.push({ name: `${dir}/images/${a.name}`, data: a.bytes });
  });
  entries.unshift({ name: "manifest.json", data: encodeUtf8(JSON.stringify(manifest)) });
  return zipStore(entries);
}
