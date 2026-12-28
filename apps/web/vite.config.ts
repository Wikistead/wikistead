import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
// The dev proxy comes from the shared origin route table, so dev and the production edge route the
// same paths.
import { PROXIED_ROUTES, type OriginRoute } from "../../infra/routes/origin-routes.mjs";
// The app shell's CSP is a meta tag in the built index.html (build only). Excalidraw's fonts are
// bundled so the policy needs no third-party font origin.
import { cspMetaPlugin, excalidrawFontsPlugin, excalidrawFontSourcePlugin, excalidrawWorkerChunks } from "./csp-policy";

const proxiedRoutes: OriginRoute[] = PROXIED_ROUTES;

const SERVER_TARGET = () => process.env.API_PROXY_TARGET ?? "http://localhost:4000";
const COLLAB_TARGET = () => process.env.COLLAB_PROXY_TARGET ?? "http://localhost:4100";

const devProxy = Object.fromEntries(
  proxiedRoutes.map((r) => [
    r.path,
    {
      target: r.upstream === "collab" ? COLLAB_TARGET() : SERVER_TARGET(),
      // Host is preserved so the API resolves the tenant from it (dev.localhost → "dev").
      changeOrigin: false,
      ...(r.ws ? { ws: true } : {}),
      // Only /api is stripped, per the same table column the edge configs are checked against.
      ...(r.strip ? { rewrite: (p: string) => p.slice(r.path.length) || "/" } : {}),
      // In production /pub is served by the server's HTML shell, which needs a built index.html.
      // Dev has none, so serve the SPA; the client router renders the same public page.
      ...(r.path === "/pub" ? { bypass: () => "/index.html" } : {}),
    },
  ]),
);

export default defineConfig({
  plugins: [react(), tailwindcss(), cspMetaPlugin(), excalidrawFontsPlugin(), excalidrawFontSourcePlugin()],
  // The e2e harness runs two dev servers from this directory with identical optimizer hashes. On a
  // cold cache they would pre-bundle into the same deps directory and clobber each other. The
  // harness gives the second server its own cache directory. Unset, Vite's default applies.
  ...(process.env.WKS_VITE_CACHE_DIR ? { cacheDir: process.env.WKS_VITE_CACHE_DIR } : {}),
  resolve: {
    // `@/…` → src/… (shadcn convention). Existing relative imports keep working.
    alias: { "@": new URL("./src", import.meta.url).pathname },
  },
  // A second HTML entry (pdf-frame.html) runs pdf.js inside a `sandbox="allow-scripts"` iframe (an
  // opaque origin) that the PDF viewer posts bytes into. pdf.js is code-split into this entry, so
  // only pages that show a PDF load it.
  build: {
    // Never inline font files. Vite's 4KB default would turn dozens of small woff2 subsets into
    // ~100KB of base64 in the main stylesheet. As files they load only when their unicode-range is used.
    assetsInlineLimit: (file: string) => (/\.woff2?$/.test(file) ? false : undefined),
    rollupOptions: {
      input: {
        main: new URL("./index.html", import.meta.url).pathname,
        "pdf-frame": new URL("./pdf-frame.html", import.meta.url).pathname,
      },
      output: { manualChunks: excalidrawWorkerChunks },
    },
  },
  // Same-origin model, as in production: /api and /collab are proxied so the host-only session cookie
  // is sent. Targets come from env so the e2e harness can use its own ports.
  server: {
    port: Number(process.env.WEB_PORT ?? 5173),
    // The sandboxed PDF iframe has an opaque origin, so its module scripts load in CORS mode with
    // `Origin: null` and are blocked without an ACAO header. These static assets carry no credentials,
    // so `*` does not weaken the sandbox. Production must send the same header for the pdf-frame assets.
    headers: { "Access-Control-Allow-Origin": "*" },
    proxy: devProxy,
  },
});
