// The app shell's CSP, written into the built `index.html` as a `<meta>` tag.
//
//   - It goes right after `<meta charset>`: a meta CSP only covers what follows it, and the charset
//     must stay within the first 1024 bytes.
//   - Not in `pdf-frame.html`: its sandboxed opaque origin makes `'self'` match nothing and would break
//     the PDF viewer.
//   - Build only, because Vite's dev server needs inline evaluation for HMR.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, sep } from "node:path";
import type { Plugin, Rollup } from "vite";
import { EXCALIDRAW_ASSET_PATH } from "./excalidraw-asset-path";

/**
 * The policy, directive by directive:
 *   script-src   `'wasm-unsafe-eval'` for Excalidraw's WebAssembly font subsetting. `'unsafe-eval'` stays off.
 *   worker-src   `blob:` for pica's image-resize worker. Not `data:`, which would be an XSS gadget.
 *   style-src    `'unsafe-inline'` for CodeMirror's runtime-positioned widgets.
 *   img/connect  `https:` because the attachment store is a deployment-configured origin the build
 *                cannot name. `http:` covers self-hosts whose store presigns plain `http://` URLs. This
 *                policy does not limit exfiltration. The renderer does: `md-render.ts` builds DOM nodes
 *                without innerHTML, and `safeHref` (@wikistead/macro-render) drops unsafe URL schemes.
 *   connect-src  `blob:` because export, print and the PDF viewer read back object URLs this page made.
 *                `'self'` does not cover them, and no other origin can make one this page can read.
 *   font-src     `'self'` covers Excalidraw's bundled fonts. `data:` is for the print export, whose
 *                `srcdoc` iframe inherits this policy and embeds the code font as a data URL.
 *   frame-src    `'self' https:`. The embed allowlist is enforced client-side. `/pub/*` also gets a
 *                per-tenant `frame-src` header from `public-shell.ts`, and both apply.
 *   frame-ancestors cannot be set in a meta tag, so the reverse proxy sends it.
 */
export const CSP_DIRECTIVES: ReadonlyArray<readonly [string, string]> = [
  ["default-src", "'self'"],
  ["script-src", "'self' 'wasm-unsafe-eval'"],
  ["worker-src", "'self' blob:"],
  ["style-src", "'self' 'unsafe-inline'"],
  ["img-src", "'self' data: blob: https: http:"],
  ["font-src", "'self' data:"],
  ["connect-src", "'self' blob: wss: https: http:"],
  ["frame-src", "'self' https:"],
  ["object-src", "'none'"],
  ["base-uri", "'self'"],
];

export const CSP_POLICY: string = CSP_DIRECTIVES.map(([name, value]) => `${name} ${value}`).join("; ");

const META_CHARSET = /<meta\s+charset=["']?utf-8["']?\s*\/?>/i;

/** Inserts the tag right after `<meta charset>` and throws if there is none. */
export function injectCspMeta(html: string, policy: string = CSP_POLICY): string {
  const m = META_CHARSET.exec(html);
  if (!m) throw new Error("index.html has no <meta charset=\"utf-8\"> to anchor the CSP tag after");
  const at = m.index + m[0].length;
  return `${html.slice(0, at)}<meta http-equiv="Content-Security-Policy" content="${policy}">${html.slice(at)}`;
}

/** Build-only: inject into `index.html` and nothing else. */
export function cspMetaPlugin(): Plugin {
  return {
    name: "wikistead:csp-meta",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler(html, ctx) {
        // `ctx.filename` is the source path. Skip pdf-frame.html (see the header).
        if (!/(^|[\\/])index\.html$/.test(ctx.filename)) return html;
        return injectCspMeta(html);
      },
    },
  };
}

// ── Excalidraw fonts, self-hosted ──────────────────────────────────────────────────────────────────
// Excalidraw loads fonts from `window.EXCALIDRAW_ASSET_PATH`. Copying its `dist/prod/fonts/` into the
// bundle avoids the esm.sh CDN it uses otherwise, and a `font-src` exception. The path constant lives in `./excalidraw-asset-path.ts` so browser code can import it without `node:fs`.
export { EXCALIDRAW_ASSET_PATH };

/** The package's production entry is index.js under `dist/prod`, and its `fonts/` sibling is what ships. */
export function excalidrawProdDir(): string {
  const require = createRequire(import.meta.url);
  return dirname(require.resolve("@excalidraw/excalidraw"));
}
export function excalidrawFontsDir(): string {
  const dir = join(excalidrawProdDir(), "fonts");
  if (!statSync(dir).isDirectory()) throw new Error(`Excalidraw ships no fonts/ beside its entry: ${dir}`);
  return dir;
}

export function listFilesUnder(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const p = join(dir, entry);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(p);
    }
  };
  walk(root);
  return out.sort();
}

/** Build-only: every file under the package's `fonts/` lands at `/excalidraw/fonts/<same path>`. */
export function excalidrawFontsPlugin(): Plugin {
  return {
    name: "wikistead:excalidraw-fonts",
    apply: "build",
    generateBundle() {
      const root = excalidrawFontsDir();
      for (const file of listFilesUnder(root)) {
        const rel = relative(root, file).split(sep).join("/");
        this.emitFile({ type: "asset", fileName: `${EXCALIDRAW_ASSET_PATH.slice(1)}fonts/${rel}`, source: readFileSync(file) });
      }
    },
  };
}

// Two changes to Excalidraw 0.18.1, which has no option for either. Remove each one when a release makes it
// unnecessary. The build stops if the code they change is no longer there.
const EXCALIDRAW_CHANGES: ReadonlyArray<{ find: RegExp; replace: string }> = [
  // It adds its CDN as a second source for every font even when the asset path is set, and the browser reports
  // each one as blocked. Add the CDN only when there is no other source, as the open upstream fix does:
  // https://github.com/excalidraw/excalidraw/issues/12609
  // https://github.com/excalidraw/excalidraw/pull/12618
  { find: /(\w+)\.push\(new URL\((\w+),\s*(\w+)\.ASSETS_FALLBACK_URL\)\)/, replace: "$1.length||$1.push(new URL($2,$3.ASSETS_FALLBACK_URL))" },
  // It gives up on its font worker when an answer takes over a second, start included. The page then does the
  // work, with code the policy blocks. Wait 30 seconds, for slow devices.
  { find: /(?<option>\.workerTTL\s*=\s*\w+\.ttl\s*\|\|\s*)1e3/, replace: "$<option>30000" },
];

export function excalidrawChangesPlugin(): Plugin {
  return {
    name: "wikistead:excalidraw-changes",
    apply: "build",
    transform(code, id) {
      if (!id.includes("/@excalidraw/excalidraw/dist/") || !code.includes("ASSETS_FALLBACK_URL")) return null;
      let out = code;
      for (const { find, replace } of EXCALIDRAW_CHANGES) {
        if (!find.test(out)) this.error(`Excalidraw's code has changed: ${find} not found. Check whether this change is still needed.`);
        out = out.replace(find, replace);
      }
      return { code: out, map: null };
    },
  };
}

/**
 * Rollup `manualChunks`: the modules Excalidraw's font worker shares with the rest of Excalidraw get a chunk
 * of their own. Otherwise they land in an app chunk, and the worker fails loading code that needs a page.
 */
export const excalidrawWorkerChunks: Rollup.GetManualChunk = (id, { getModuleInfo }) => {
  const importers = getModuleInfo(id)?.importers ?? [];
  const isSubset = (file: string) => /\/@excalidraw\/excalidraw\/dist\/\w+\/subset-\w+\.chunk\.js$/.test(file);
  return importers.some(isSubset) && !importers.every(isSubset) ? "excalidraw-shared" : undefined;
};
