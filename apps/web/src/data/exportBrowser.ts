import type { ListHostSeam } from "../editor/macros/md-render";
import { buildExportDocument, inlineTransientImages, inlineCodeFontFaces, collectAppCss } from "./exportDocument";
import { stripLoading } from "../ui/loading-block";

// Download and print share one path so they cannot drift. Macros such as mermaid render asynchronously,
// so the body is settled before serialization.

// The same member-scoped resolvers the editor uses, so the file shows what the exporting member sees.
export interface ExportHosts {
  // Server-rendered diagrams (plantuml). Without it they fall back to source.
  readonly diagram?: { render(lang: string, source: string): Promise<Blob | { ok: true; blob: Blob } | { ok: false; reason?: string } | null>; handles(lang: string): boolean };
  // `:::embed-page` declares exportFidelity "preserve", so its content must be resolved into the file.
  readonly transclude?: { resolve(refId: string): Promise<string | null>; deniedLabel: string };
  // Attachment images and `:::tagged` / `:::children`. The server re-checks view on every request.
  readonly image?: { resolve(id: string): Promise<string | null> };
  readonly list?: ListHostSeam;
}

async function renderBody(md: string, hosts?: ExportHosts, blobUrls: string[] = []): Promise<HTMLElement> {
  const { renderMarkdownToDom, withDiagramHost, withEmbedHost, withTranscludeHost, withImageHost, withListHost } = await import("../editor/macros/md-render");
  // A file cannot host a live iframe, so an empty allowlist makes the embed builder emit a plain link.
  const { buildEmbedElement } = await import("../editor/macros/embed");
  const host = document.createElement("div");
  host.className = "wks-prose";
  host.setAttribute("data-export-staging", "");
  host.setAttribute("aria-hidden", "true");
  // Off-screen instead of display:none, because diagram renderers measure text and display:none measures as zero.
  host.style.cssText = "position:fixed;left:-10000px;top:0;width:46rem;pointer-events:none;";
  document.body.appendChild(host);
  // Wait for every async host call. settle() alone has a 4s ceiling, and a slow renderer would leave
  // placeholders in the file.
  const pending: Promise<unknown>[] = [];
  const tracked = hosts?.diagram
    ? { handles: (l: string) => hosts.diagram!.handles(l),
        render: (l: string, src: string) => { const p = hosts.diagram!.render(l, src); pending.push(p.catch(() => null)); return p } }
    : null;
  const tracedTransclude = hosts?.transclude
    ? { deniedLabel: hosts.transclude.deniedLabel,
        resolve: (refId: string) => { const p = hosts.transclude!.resolve(refId); pending.push(p.catch(() => null)); return p } }
    : null;
  // Images become blob: URLs (later inlined as data:) because presigned URLs expire.
  const trackedImage = hosts?.image
    ? { resolve: (id: string) => { const p = hosts.image!.resolve(id).then((u) => fetchAsBlobUrl(u, blobUrls)); pending.push(p.catch(() => null)); return p } }
    : null;
  const trackedList: ListHostSeam | null = hosts?.list
    ? { ...hosts.list, fetch: (name, body) => { const p = hosts.list!.fetch(name, body); pending.push(p.catch(() => null)); return p } }
    : null;
  const { withMacroTheme } = await import("../editor/macros/theme");
  // Light theme: the export document is always light.
  withMacroTheme("light", () => withDiagramHost(tracked, () => withTranscludeHost(tracedTransclude, () => withImageHost(trackedImage, () => withListHost(trackedList, () => withEmbedHost({ build: (url: string) => buildEmbedElement(url, []) }, () => {
    host.appendChild(renderMarkdownToDom(md));
  }))))));
  await Promise.race([
    Promise.allSettled(pending),
    new Promise((r) => setTimeout(r, DIAGRAM_BUDGET_MS)),
  ]);
  await settle(host);
  return host;
}

// Read an attachment URL into a blob: URL. On failure, return the original URL.
async function fetchAsBlobUrl(url: string | null, made: string[]): Promise<string | null> {
  if (!url) return url;
  try {
    const res = await fetch(url);
    if (!res.ok) return url;
    const blobUrl = URL.createObjectURL(await res.blob());
    made.push(blobUrl);
    return blobUrl;
  } catch {
    return url;
  }
}

/** How long the export waits for host-rendered diagrams before giving up on them. */
const DIAGRAM_BUDGET_MS = 20_000;

// Macros have no completion signal, so wait until the markup stops changing, up to a ceiling.
async function settle(host: HTMLElement, budgetMs = 4000, quietMs = 150): Promise<void> {
  const deadline = Date.now() + budgetMs;
  let last = "";
  let stable = 0;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, quietMs));
    const now = host.innerHTML;
    if (now === last) { stable += 1; if (stable >= 2) return } else { stable = 0; last = now }
  }
}

async function withDocument<T>(md: string, title: string, hosts: ExportHosts | undefined, use: (html: string) => T | Promise<T>): Promise<T> {
  const blobUrls: string[] = [];
  const host = await renderBody(md, hosts, blobUrls);
  try {
    stripLoading(host); // whatever is still loading goes into the file as its sentence
    await inlineTransientImages(host);
    // Async, so it runs here instead of in the synchronous buildExportDocument.
    const css = await inlineCodeFontFaces(collectAppCss());
    return await use(buildExportDocument({ title, body: host, css }));
  } finally {
    host.remove();
    for (const u of blobUrls) URL.revokeObjectURL(u);
  }
}

// Download the page as a standalone .html file.
export async function downloadBrowserExport(md: string, title: string, hosts?: ExportHosts): Promise<void> {
  await withDocument(md, title, hosts, (html) => {
    const blob = new Blob([html], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${(title || "Untitled").replace(/[\\/:*?"<>|]/g, "_")}.html`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Revoking synchronously can cancel the download in some browsers.
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  });
}

// Print the same document the download produces, from a hidden iframe.
export async function printBrowserExport(md: string, title: string, hosts?: ExportHosts): Promise<void> {
  await withDocument(md, title, hosts, async (html) => {
    const iframe = document.createElement("iframe");
    iframe.setAttribute("aria-hidden", "true");
    iframe.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden;";
    document.body.appendChild(iframe);
    const remove = () => { if (iframe.parentNode) iframe.remove() };
    await new Promise<void>((resolve) => {
      iframe.addEventListener("load", () => resolve(), { once: true });
      iframe.srcdoc = html;
    });
    const win = iframe.contentWindow;
    if (!win) { remove(); return }
    win.addEventListener("afterprint", () => setTimeout(remove, 0), { once: true });
    try { win.focus(); win.print() } finally { setTimeout(remove, 60_000) }
  });
}
