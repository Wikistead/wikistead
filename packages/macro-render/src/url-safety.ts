// URL scheme check for every rendered link. A blocklist, since CommonMark allows relative,
// fragment, mailto and custom schemes:
//   1. strip angle brackets from `<…>` destinations;
//   2. remove C0 controls and DEL, which browsers ignore inside URLs (so `java\tscript:` is caught);
//   3. reject javascript:, data:, vbscript: and file:.
// Returns null when the URL must not become an href.

// Built from code points so no literal control bytes live in this source file.
const URL_CONTROL_CHARS = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}]`, "g");

export function safeHref(url: string): string | null {
  let u = url.trim();
  if (u.length >= 2 && u.startsWith("<") && u.endsWith(">")) u = u.slice(1, -1);
  u = u.replace(URL_CONTROL_CHARS, "");
  if (/^\s*(javascript|data|vbscript|file):/i.test(u)) return null;
  const trimmed = u.trim();
  return trimmed || null;
}
