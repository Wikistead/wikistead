// The app shell's CSP: directives, meta tag placement, and self-hosted Excalidraw fonts.
import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import {
  CSP_DIRECTIVES, CSP_POLICY, injectCspMeta, cspMetaPlugin, excalidrawFontsDir, excalidrawProdDir, excalidrawFontsPlugin, listFilesUnder, EXCALIDRAW_ASSET_PATH,
} from "../csp-policy";
import viteConfig from "../vite.config";

const directive = (name: string): string => {
  const hit = CSP_DIRECTIVES.find(([n]) => n === name);
  if (!hit) throw new Error(`no ${name} directive`);
  return hit[1];
};

describe("the shell CSP policy", () => {
  it("script-src allows wasm compilation but not 'unsafe-eval'", () => {
    expect(directive("script-src")).toBe("'self' 'wasm-unsafe-eval'");
    expect(CSP_POLICY).not.toContain("'unsafe-eval'");
    expect(CSP_POLICY).not.toContain("'unsafe-hashes'");
  });

  it("lets worker-src allow blob: and keeps data: out", () => {
    expect(directive("worker-src")).toBe("'self' blob:");
    expect(directive("worker-src")).not.toContain("data:");
  });

  // data: is for the @font-face that printBrowserExport's srcdoc frame inherits.
  it("limits font-src to 'self' data: and never lists esm.sh", () => {
    expect(directive("font-src")).toBe("'self' data:");
    expect(CSP_POLICY).not.toContain("esm.sh");
  });

  // http: is allowed so self-hosted storage without TLS still works.
  it("allows https: and http: for storage while object-src and base-uri stay locked down", () => {
    expect(directive("img-src")).toBe("'self' data: blob: https: http:");
    expect(directive("connect-src")).toBe("'self' blob: wss: https: http:");
    expect(directive("object-src")).toBe("'none'");
    expect(directive("base-uri")).toBe("'self'");
  });

  it("omits frame-ancestors, which a meta tag cannot carry", () => {
    expect(CSP_POLICY).not.toContain("frame-ancestors");
    expect(CSP_POLICY).not.toContain("report-uri");
  });
});

describe("build plugins", () => {
  it("the resolved Vite config includes the CSP and font plugins", async () => {
    const resolved = typeof viteConfig === "function"
      ? await (viteConfig as (env: { command: "build"; mode: string }) => unknown)({ command: "build", mode: "production" })
      : viteConfig;
    const plugins = (resolved as { plugins?: unknown[] }).plugins ?? [];
    const names = plugins.flat(Infinity).filter((p): p is { name?: string } => !!p && typeof p === "object").map((p) => p.name);
    expect(names, "cspMetaPlugin missing from the build").toContain("wikistead:csp-meta");
    expect(names, "excalidrawFontsPlugin missing from the build").toContain("wikistead:excalidraw-fonts");
  });
});

describe("CSP meta tag placement", () => {
  const shell = readFileSync(join(dirname(new URL(import.meta.url).pathname), "..", "index.html"), "utf8");

  it("goes right after <meta charset>, before any <link> or <script>", () => {
    const out = injectCspMeta(shell);
    const csp = out.indexOf('<meta http-equiv="Content-Security-Policy"');
    const charset = out.indexOf('<meta charset="utf-8" />');
    expect(charset, "charset tag missing").toBeGreaterThan(-1);
    expect(csp).toBe(charset + '<meta charset="utf-8" />'.length);
    expect(csp, "before the first <link>").toBeLessThan(out.indexOf("<link"));
    expect(csp, "before the first <script>").toBeLessThan(out.indexOf("<script"));
    expect(out).toContain(`content="${CSP_POLICY}"`);
    expect(charset, "charset tag within the first 1024 bytes").toBeLessThan(1024);
  });

  it("throws when there is no charset tag", () => {
    expect(() => injectCspMeta("<html><head><title>x</title></head></html>")).toThrow(/charset/);
  });

  it("is build-only and skips pdf-frame.html", () => {
    const plugin = cspMetaPlugin();
    expect(plugin.apply).toBe("build");
    const hook = plugin.transformIndexHtml as { handler: (html: string, ctx: { filename: string }) => string };
    const html = '<html><head><meta charset="utf-8" /></head></html>';
    expect(hook.handler(html, { filename: "/x/apps/web/index.html" })).toContain("Content-Security-Policy");
    expect(hook.handler(html, { filename: "/x/apps/web/pdf-frame.html" }), "pdf-frame.html relies on its sandbox only").toBe(html);
  });
});

describe("self-hosted Excalidraw fonts", () => {
  it("every font referenced by Excalidraw exists in the copied directory", () => {
    const root = excalidrawFontsDir();
    const files = new Set(listFilesUnder(root).map((f) => f.slice(root.length + 1)));
    expect(files.size, "no fonts found in the package").toBeGreaterThan(50);
    // The URIs live in the package's own chunks as `./fonts/<family>/<file>.woff2`.
    const prod = excalidrawProdDir();
    const referenced = new Set<string>();
    for (const chunk of listFilesUnder(prod).filter((f) => f.endsWith(".js"))) {
      for (const m of readFileSync(chunk, "utf8").matchAll(/"\.\/fonts\/([^"]+\.woff2)"/g)) referenced.add(m[1]!);
    }
    expect(referenced.size, "no font references found").toBeGreaterThan(10);
    const missing = [...referenced].filter((r) => !files.has(r));
    expect(missing, "referenced fonts missing from the copy").toEqual([]);
  });

  // Reads the library's font URL resolver to check that it tries EXCALIDRAW_ASSET_PATH before
  // falling back to the esm.sh CDN.
  it("Excalidraw's resolver tries EXCALIDRAW_ASSET_PATH before the CDN fallback", () => {
    const prod = excalidrawProdDir();
    const hits: { chunk: string; gap: number }[] = [];
    for (const chunk of listFilesUnder(prod).filter((f) => f.endsWith(".js"))) {
      const src = readFileSync(chunk, "utf8");
      const fallbackDeclaredAt = src.indexOf("ASSETS_FALLBACK_URL");
      if (fallbackDeclaredAt === -1) continue;
      const checksAssetPath = src.indexOf("typeof window.EXCALIDRAW_ASSET_PATH");
      expect(checksAssetPath, `${chunk} uses ASSETS_FALLBACK_URL without checking EXCALIDRAW_ASSET_PATH`).toBeGreaterThan(-1);
      // Both terms are in one small method. The window avoids unrelated matches in the large chunk.
      const fallbackUsedAfterCheck = src.indexOf("ASSETS_FALLBACK_URL", checksAssetPath);
      expect(fallbackUsedAfterCheck, "fallback should be used after the EXCALIDRAW_ASSET_PATH check").toBeGreaterThan(checksAssetPath);
      const gap = fallbackUsedAfterCheck - checksAssetPath;
      expect(gap, "check and fallback should be in the same method").toBeLessThan(800);
      const between = src.slice(checksAssetPath, fallbackUsedAfterCheck);
      expect(between, "no self-hosted candidate URL queued before the fallback").toMatch(/push\(new URL\(/);
      hits.push({ chunk, gap });
    }
    expect(hits.length, "expected exactly one chunk with the resolver").toBe(1);
  });

  it("the app's asset path matches the plugin's output directory", () => {
    expect(EXCALIDRAW_ASSET_PATH).toBe("/excalidraw/");
    expect(existsSync(excalidrawFontsDir())).toBe(true);
  });

  // Resolves each emitted file with the URL API, independently of how the plugin builds fileName.
  it("emits every font where Excalidraw's URL resolution looks for it", () => {
    const emitted: string[] = [];
    const ctx = { emitFile: (f: { fileName?: string }) => { if (f.fileName) emitted.push(f.fileName) } };
    const plugin = excalidrawFontsPlugin();
    (plugin.generateBundle as unknown as (this: typeof ctx) => void).call(ctx);
    expect(emitted.length, "no emitted assets captured").toBeGreaterThan(50);
    const origin = "https://shell.example";
    for (const fileName of emitted) {
      expect(fileName.startsWith(`${EXCALIDRAW_ASSET_PATH.slice(1)}fonts/`)).toBe(true);
      const relFromFontsDir = fileName.slice(`${EXCALIDRAW_ASSET_PATH.slice(1)}fonts/`.length);
      const resolved = new URL(`./fonts/${relFromFontsDir}`, `${origin}${EXCALIDRAW_ASSET_PATH}`);
      expect(resolved.pathname).toBe(`/${fileName}`);
    }
  });
});
