// Builds a standalone HTML file from the rendered DOM plus the app's stylesheet. The output is inert (no
// scripts, handlers or non-raster data: URLs) and has no app chrome. The root is `.wks-export-doc`, not
// `data-print-root`: the app stylesheet hides the print portal on screen, so the file would open blank.

// App controls (no document content). Matched against the clone only.
const CHROME_SELECTORS = [
  "button",
  "[data-testid=callout-panel] > .cm-lp-callout-panel-icon ~ button",
  ".cm-lp-code-copy",
  ".cm-lp-macro-btnrow",
  ".cm-lp-macro-richui-raw",
  ".cm-macro-presence-box",
  ".cm-lp-todo-demote",
  // Not the bare attribute: the fence header is contenteditable="false" and must stay.
  "[contenteditable=true]",
  "[data-print-hide]",
];

// URL-bearing attributes. Disallowed schemes are dropped instead of rewritten.
const URL_ATTRS = ["href", "src", "xlink:href", "action", "formaction", "poster", "background"];
// Raster only: an svg data: URL is a document that can run script. Drawn SVGs travel as elements.
const ALLOWED_DATA_IMAGE = /^data:image\/(?:png|jpeg|gif|webp)[;,]/i;
const RASTER_BLOB_TYPE = /^image\/(?:png|jpeg|gif|webp)$/i;

// A tab strip hides inactive panels, which would drop their content on paper. Each panel becomes a
// section titled with its tab's label.
function expandTabs(root: HTMLElement): void {
  for (const tabs of Array.from(root.querySelectorAll(".cm-lp-tabs"))) {
    const labels = Array.from(tabs.querySelectorAll(".cm-lp-tabbar .cm-lp-tab")).map((b) => (b.textContent || "").trim());
    const panels = Array.from(tabs.querySelectorAll(".cm-lp-tabpanels > .cm-lp-tabpanel")) as HTMLElement[];
    if (!panels.length) continue;
    const out = document.createElement("div");
    out.className = "cm-lp-tabs wks-export-tabs";
    // Keep the macro's element name on the rebuilt node.
    const name = tabs.getAttribute("data-wks-el");
    if (name) out.setAttribute("data-wks-el", name);
    panels.forEach((panel, i) => {
      const section = document.createElement("section");
      section.className = "cm-lp-tabpanel cm-lp-tabpanel-active"; // the class the app styles a shown panel with
      const label = labels[i];
      if (label) {
        const h = document.createElement("div");
        h.className = "cm-lp-tab-label";
        h.textContent = label; // text, never markup
        section.appendChild(h);
      }
      while (panel.firstChild) section.appendChild(panel.firstChild);
      out.appendChild(section);
    });
    tabs.replaceWith(out);
  }
}

// Disclosures are exported open, since a closed body cannot be opened on paper.
function openDisclosures(root: HTMLElement): void {
  for (const d of Array.from(root.querySelectorAll("details"))) (d as HTMLDetailsElement).open = true;
}

function stripChrome(root: HTMLElement): void {
  for (const sel of CHROME_SELECTORS) {
    for (const el of Array.from(root.querySelectorAll(sel))) el.remove();
  }
  for (const el of Array.from(root.querySelectorAll("[contenteditable]"))) el.removeAttribute("contenteditable");
}

// Callout icons are CSS masks with svg data: URLs, which sanitizeCss drops. So the icon is read from the
// live element's `--cb-icon` and inlined as an svg element, which still passes through makeInert.
const ICON_TAGS = new Set(["svg", "g", "path", "circle", "ellipse", "line", "polyline", "polygon", "rect"]);
const ICON_ATTRS = new Set([
  "viewBox", "d", "cx", "cy", "r", "rx", "ry", "x", "y", "x1", "y1", "x2", "y2",
  "width", "height", "points", "fill", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin",
]);
const SVG_NS = "http://www.w3.org/2000/svg";

/** Rebuild an svg from an allow-list of tags and attributes, so no handler or nested document is copied. */
function rebuildIcon(src: SVGElement, doc: Document): SVGElement | null {
  const tag = src.tagName.toLowerCase();
  if (!ICON_TAGS.has(tag)) return null;
  const el = doc.createElementNS(SVG_NS, tag) as SVGElement;
  for (const attr of Array.from(src.attributes)) {
    if (!ICON_ATTRS.has(attr.name)) continue;
    // The mask painted with the callout colour. As an element, inherit it via currentColor.
    const value = /^(fill|stroke)$/.test(attr.name) && attr.value !== "none" ? "currentColor" : attr.value;
    el.setAttribute(attr.name, value);
  }
  for (const child of Array.from(src.children)) {
    const rebuilt = rebuildIcon(child as SVGElement, doc);
    if (rebuilt) el.appendChild(rebuilt);
  }
  return el;
}

export function iconFromCssUrl(value: string, doc: Document = document): SVGElement | null {
  const url = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/i.exec(value);
  const raw = (url?.[1] ?? url?.[2] ?? url?.[3] ?? "").trim();
  if (!/^data:image\/svg\+xml[,;]/i.test(raw)) return null;
  const comma = raw.indexOf(",");
  const payload = raw.slice(comma + 1);
  let source: string;
  try {
    source = /;base64/i.test(raw.slice(0, comma)) ? atob(payload) : decodeURIComponent(payload);
  } catch { return null }
  const parsed = new DOMParser().parseFromString(source, "image/svg+xml");
  if (parsed.querySelector("parsererror")) return null;
  const root = parsed.documentElement as unknown as SVGElement;
  return root.tagName.toLowerCase() === "svg" ? rebuildIcon(root, doc) : null;
}

/**
 * Copy each live icon into the matching clone element. Must run while the clone is still identical to the
 * live tree, because only the live tree has computed styles.
 */
export function inlineIcons(live: HTMLElement, clone: HTMLElement): void {
  const holders = Array.from(live.querySelectorAll<HTMLElement>("[data-icon]"));
  const targets = Array.from(clone.querySelectorAll<HTMLElement>("[data-icon]"));
  if (holders.length !== targets.length) return; // parallel walk broken, so leave the file as it was
  holders.forEach((holder, i) => {
    const cs = getComputedStyle(holder);
    const icon = iconFromCssUrl(cs.getPropertyValue("--cb-icon"), clone.ownerDocument);
    if (!icon) return;
    const target = targets[i]!;
    icon.setAttribute("width", "100%");
    icon.setAttribute("height", "100%");
    // Resolved from the live element: the variable may come from a class the export CSS lacks.
    const colour = cs.getPropertyValue("--cb-color").trim() || cs.backgroundColor;
    if (colour) target.style.color = colour;
    target.setAttribute("data-export-icon", "");
    target.appendChild(icon);
  });
}

function makeInert(root: HTMLElement): void {
  for (const el of Array.from(root.querySelectorAll("script, iframe, object, embed, form"))) el.remove();
  for (const el of Array.from(root.querySelectorAll("*"))) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on")) { el.removeAttribute(attr.name); continue }
      if (URL_ATTRS.includes(name)) {
        const v = (attr.value || "").trim();
        // blob: URLs die with their document. inlineTransientImages has inlined the ones it could read.
        if (/^(javascript|vbscript|data|blob):/i.test(v) && !ALLOWED_DATA_IMAGE.test(v)) el.removeAttribute(attr.name);
      }
    }
  }
}

// Host-rendered diagrams (plantuml) are `<img src="blob:…">`, which a saved file cannot resolve. Inline
// each as a raster data: URL. Anything unreadable keeps its src and makeInert drops it.
async function loadBlobAsDataUrl(src: string): Promise<string | null> {
  const blob = await (await fetch(src)).blob();
  if (!RASTER_BLOB_TYPE.test(blob.type)) return null;
  return await new Promise<string | null>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(typeof r.result === "string" ? r.result : null);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

export async function inlineTransientImages(
  root: HTMLElement,
  load: (src: string) => Promise<string | null> = loadBlobAsDataUrl,
): Promise<void> {
  const imgs = Array.from(root.querySelectorAll('img[src^="blob:"]'));
  await Promise.all(imgs.map(async (img) => {
    const data = await load(img.getAttribute("src")!).catch(() => null);
    if (data && ALLOWED_DATA_IMAGE.test(data)) img.setAttribute("src", data);
  }));
}

// The app's CSS, read from the live document. Cross-origin sheets are unreadable and skipped.
export function collectAppCss(doc: Document = document): string {
  const parts: string[] = [];
  for (const sheet of Array.from(doc.styleSheets)) {
    let rules: CSSRuleList | null = null;
    try { rules = (sheet as CSSStyleSheet).cssRules } catch { rules = null }
    if (!rules) continue;
    for (const rule of Array.from(rules)) parts.push(rule.cssText);
  }
  return parts.join("\n");
}

// Only the code font is embedded: @font-face URLs are root-absolute and would 404 from disk, and embedding
// every face makes a huge file. Other faces are removed so their stacks fall back to a generic. The family
// comes from --font-code because fonts are a user setting.
const FONT_FACE_BLOCK = /@font-face\s*\{[^}]*\}/gi
const FAMILY_IN_BLOCK = /font-family\s*:\s*([^;}]+)/i
const URL_IN_BLOCK = /url\(\s*(['"]?)([^)'"]+)\1\s*\)/i

/** The family names in a CSS font stack, unquoted and lowercased. */
export function familiesInStack(stack: string): string[] {
  return stack.split(",").map((s) => s.trim().replace(/^['"]|['"]$/g, "").toLowerCase()).filter(Boolean)
}

async function fetchAsDataUrl(url: string): Promise<string | null> {
  try {
    const res = await fetch(url)
    if (!res.ok) return null
    const buf = new Uint8Array(await res.arrayBuffer())
    let bin = ""
    for (const b of buf) bin += String.fromCharCode(b)
    return `data:font/woff2;base64,${btoa(bin)}`
  } catch { return null }
}

/** Rewrite the CSS so the code face is embedded and no other @font-face remains. */
export async function inlineCodeFontFaces(
  css: string,
  opts: {
    codeStack?: string
    fetchFont?: (url: string) => Promise<string | null>
  } = {},
): Promise<string> {
  const stack = opts.codeStack
    ?? (typeof getComputedStyle === "function"
      ? getComputedStyle(document.documentElement).getPropertyValue("--font-code")
      : "")
  // First family only: the stack's Japanese fallback would add megabytes.
  const wanted = new Set(familiesInStack(stack).slice(0, 1))
  const fetchFont = opts.fetchFont ?? fetchAsDataUrl
  const blocks = css.match(FONT_FACE_BLOCK) ?? []
  const replacements = new Map<string, string>()
  for (const block of blocks) {
    const family = FAMILY_IN_BLOCK.exec(block)?.[1]?.trim().replace(/^['"]|['"]$/g, "").toLowerCase()
    const url = URL_IN_BLOCK.exec(block)?.[2]
    // Not the code face, or nothing to fetch. Drop the rule so the file has no 404.
    if (!family || !url || !wanted.has(family) || /^data:/i.test(url)) {
      replacements.set(block, /^data:/i.test(url ?? "") && family && wanted.has(family) ? block : "")
      continue
    }
    const data = await fetchFont(url)
    replacements.set(block, data ? block.replace(URL_IN_BLOCK, () => `url(${data})`) : "")
  }
  let out = css
  for (const [from, to] of replacements) out = out.split(from).join(to)
  return out
}

export interface ExportDocumentInput {
  readonly title: string;
  readonly body: HTMLElement; // the rendered read surface, diagrams included
  readonly css?: string; // defaults to the live document's stylesheets
  /**
   * The page's language, defaulting to the live document's. The stylesheet has `:root:lang(en)` rules, so a
   * hard-coded `en` would change the look of a Japanese page.
   */
  readonly lang?: string;
}

const escapeHtml = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// The CSS is inlined into a <style> block, so it must be inert too: data: URLs only for rasters and fonts,
// no `@import`, and no `</style` that would end the block early.
const CSS_SAFE_DATA_URL = /^data:(?:image\/(?:png|jpeg|gif|webp)|font\/[\w.+-]+|application\/font-woff2?)[;,]/i;

/**
 * Decode CSS escapes as the parser does (CSS Syntax §4.3.7), so the check sees the value the browser
 * sees: `url("\64 ata:…")` is a data: URL.
 */
function decodeCssEscapes(s: string): string {
  return s.replace(/\\(?:([0-9a-fA-F]{1,6})[ \t\n\f\r]?|([\s\S]))/g, (_m, hex?: string, ch?: string) => {
    if (ch !== undefined) return ch;
    const cp = parseInt(hex!, 16);
    return cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? "�" : String.fromCodePoint(cp);
  });
}

export function sanitizeCss(css: string): string {
  return css
    .replace(/@import[^;]*;?/gi, "")
    // A quoted body may contain both `)` and escaped quotes.
    .replace(
      /url\(\s*(?:"((?:\\[\s\S]|[^"\\])*)"|'((?:\\[\s\S]|[^'\\])*)'|((?:\\[\s\S]|[^)\\])*))\s*\)/gi,
      (whole, dq?: string, sq?: string, bare?: string) => {
        const url = decodeCssEscapes((dq ?? sq ?? bare ?? "").trim())
        return /^data:/i.test(url) && !CSS_SAFE_DATA_URL.test(url) ? "url()" : whole
      },
    )
    .replace(/<\s*\/\s*style/gi, "<\\/style");
}

// Build the standalone document from a clone, leaving the live surface untouched.
export function buildExportDocument(input: ExportDocumentInput): string {
  const clone = input.body.cloneNode(true) as HTMLElement;
  inlineIcons(input.body, clone); // first: needs the clone identical to the live tree
  expandTabs(clone); // before stripChrome: the labels are on the tab buttons
  openDisclosures(clone);
  stripChrome(clone);
  makeInert(clone);
  const css = sanitizeCss(input.css ?? collectAppCss());
  const t = escapeHtml(input.title || "Untitled");
  const lang = escapeHtml((input.lang ?? document.documentElement.lang ?? "").trim() || "en");
  // Always the light theme, since the file is for sharing and printing. On the inline rules (kept here so
  // the file carries no source comments):
  // - Bottom padding instead of margin, since a last child's margin does not extend the scrollable area.
  //   Off in print, where it would add a blank page.
  // - .cm-lp-tab-label is added by expandTabs(), so the app stylesheet has no rule for it.
  // - The app's icon mask rule survives with its url() emptied, so the holder drops its fill and the
  //   inlined svg strokes with the inline colour.
  return `<!doctype html>
<html lang="${lang}" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${t}</title>
<style>${css}</style>
<style>
:root{color-scheme:light}
body{margin:0;background:var(--bg,#fff);color:var(--fg,#1f2328)}
.wks-export-doc{max-width:46rem;margin:2rem auto;padding:0 1rem 8rem}
.wks-export-tabs>.cm-lp-tabpanel+.cm-lp-tabpanel{margin-top:1.2em}
.wks-export-tabs>.cm-lp-tabpanel{border-top:1px solid var(--border,#888);padding-top:0.5em}
.wks-export-tabs>.cm-lp-tabpanel:first-child{border-top:none;padding-top:0}
.cm-lp-tab-label{display:inline-block;font:inherit;font-weight:600;color:var(--fg);
  padding:0.2em 0.6em 0.2em 0;border-bottom:2px solid var(--accent);margin-bottom:0.6em}
[data-export-icon]{background:none!important;-webkit-mask:none!important;mask:none!important;
  display:inline-flex;align-items:center;justify-content:center}
[data-export-icon]>svg{display:block;width:100%;height:100%}
@page{margin:14mm}
@media print{.wks-export-doc{max-width:none;margin:0;padding-bottom:0}}
</style>
</head>
<body>
<main class="wks-export-doc wks-prose">
<h1 class="wks-export-title">${t}</h1>
${clone.innerHTML}
</main>
</body>
</html>
`;
}
