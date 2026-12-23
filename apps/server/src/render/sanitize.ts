import DOMPurify from "isomorphic-dompurify";

// Server-side sanitizer for exported, published and SSR HTML. This is the trust boundary: all rendered
// HTML, including `:::table` cells, passes through here. Policy: no inline SVG (MathML is kept for
// KaTeX), no scripts, event handlers or `javascript:` URLs, no inline `style`, and `data:` URLs only
// for raster images.

// Bump on any policy change: the export cache key includes it, so HTML from an older policy is not served.
export const SANITIZER_POLICY_VERSION = 1;

// The trailing `[;,]` rejects prefix matches such as `data:image/pngX`.
const ALLOWED_DATA_IMAGE = /^data:image\/(?:png|jpeg|gif|webp)[;,]/i;

// Attributes that can carry a URL. DOMPurify already rejects javascript:/vbscript: on these.
const URI_ATTRS = ["href", "src", "xlink:href", "action", "formaction", "poster", "background"];

let hooksInstalled = false;
function installHooks(): void {
  if (hooksInstalled) return;
  hooksInstalled = true;
  // DOMPurify allows any `data:` URL on image tags and cannot express "raster only", so drop the rest here.
  DOMPurify.addHook("afterSanitizeAttributes", (node) => {
    const el = node as unknown as Element;
    if (typeof el.getAttribute !== "function") return;
    for (const attr of URI_ATTRS) {
      const v = el.getAttribute(attr);
      if (v == null) continue;
      const val = v.trim();
      if (/^data:/i.test(val) && !ALLOWED_DATA_IMAGE.test(val)) el.removeAttribute(attr);
    }
  });
}

export function sanitizeExportHtml(dirty: string): string {
  installHooks();
  return DOMPurify.sanitize(dirty, {
    // No SVG profile: nothing emits inline SVG, and <svg>/<foreignObject> are an XSS surface.
    USE_PROFILES: { html: true, mathMl: true },
    FORBID_ATTR: ["style"],
    // Already excluded by the profiles. Listed so a profile change cannot re-enable them.
    FORBID_TAGS: ["script", "style", "svg", "foreignobject", "iframe", "object", "embed", "form"],
    ALLOW_DATA_ATTR: false,
  });
}
