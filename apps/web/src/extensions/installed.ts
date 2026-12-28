// Macros contributed by a workspace's installed extensions. Each renders in a frame (frame-host.ts).
// When the frame cannot run (no user-content origin, frame budget spent, code route refused, extension
// error), the block shows a placeholder and the source as written.
import { html } from "@wikistead/macro-render";
import type { InstalledExtensionDTO } from "../data/extensions";
import { setInstalledMacros, type DirectiveMacro, type FenceMacro, type Macro } from "../editor/macros/registry";
import { macroPlaceholder, macroFailed, PLACEHOLDER_ATTR } from "../editor/macros/placeholder";
import { frameUrlFor, mountExtensionFrame } from "./frame-host";
import { loadingBlock, recallSize, rememberSize } from "../ui/loading-block";

export interface InstalledContext {
  frameOrigin: string | null;
  fetchCode: (installId: string, version: string) => Promise<string>;
}

function sourceFallback(el: HTMLElement, name: string, body: string, retry?: () => void): void {
  el.replaceChildren();
  const note = macroFailed(name, retry);
  note.classList.add("cm-lp-macro-disabled-note");
  el.setAttribute(PLACEHOLDER_ATTR, "unreachable");
  const pre = document.createElement("pre");
  pre.className = "cm-lp-macro-disabled-source";
  pre.textContent = body;
  el.append(note, pre);
}

export { frameUrlFor };

/** How long a loaded frame has to report a height before the block offers a retry. */
const FRAME_SILENT_MS = 30_000;

function renderInFrame(ext: InstalledExtensionDTO, name: string, body: string, theme: unknown, ctx: InstalledContext): HTMLElement {
  const el = document.createElement("div");
  el.className = "cm-lp-macro wks-ext-block";
  el.setAttribute("data-wks-extension", ext.id);
  if (!ctx.frameOrigin) {
    sourceFallback(el, name, body); // unconfigured: trying again cannot help
    return el;
  }
  const frameOrigin = ctx.frameOrigin;
  const sizeKey = `ext:${ext.installId}:${body}`;
  const mount = () => {
    el.replaceChildren();
    el.removeAttribute(PLACEHOLDER_ATTR);
    // The frame has no height until the extension reports one.
    const pending = loadingBlock({ shape: "rect", label: macroPlaceholder(ext.name, "loading"), height: recallSize(sizeKey)?.height });
    el.appendChild(pending);
    let silent: ReturnType<typeof setTimeout> | undefined;
    const arrived = () => { clearTimeout(silent); pending.remove(); };
    const mounted = mountExtensionFrame(
      el,
      {
        frameUrl: frameUrlFor(frameOrigin, ext.installId),
        code: () => ctx.fetchCode(ext.installId, ext.version),
        mode: "view",
        source: body,
        theme,
      },
      {
        // The frame's height is set on the iframe itself. The block widget's shared ResizeObserver sees
        // the root grow and asks CodeMirror to re-measure (no per-macro measure call).
        onHeight: (height) => { if (height > 0) { arrived(); rememberSize(sizeKey, { width: el.offsetWidth, height }); } },
        onExit: (reason) => { arrived(); if (reason) sourceFallback(el, name, body, mount); },
      },
    );
    if (!mounted) { arrived(); sourceFallback(el, name, body, mount); return; }
    // Counted from the frame's load: a lazy frame off screen has not been asked for anything yet.
    mounted.iframe.addEventListener("load", () => {
      if (!pending.isConnected) return;
      silent = setTimeout(() => { mounted.destroy(); arrived(); sourceFallback(el, name, body, mount); }, FRAME_SILENT_MS);
    }, { once: true });
  };
  mount();
  return el;
}

export function installedMacros(list: readonly InstalledExtensionDTO[], ctx: InstalledContext): Macro[] {
  const out: Macro[] = [];
  for (const ext of list) {
    for (const c of ext.macros) {
      for (const name of c.names) {
        const common = {
          exportFidelity: c.exportFidelity,
          capabilities: [] as const,
          // Client-side HTML (copy, previews) keeps the source. The server's export reads the manifest.
          htmlRender: (body: string) => html`<pre><code>${body}</code></pre>`,
        };
        if (c.kind === "fence") {
          const m: FenceMacro = {
            kind: "fence",
            lang: name,
            ...common,
            foldable: false,
            summary: () => ext.name,
            liveRender: (body, mctx) => renderInFrame(ext, name, body, mctx.theme, ctx),
          };
          out.push(m);
        } else {
          const d = {
            kind: "directive",
            name,
            ...common,
            liveRender: (body: string, mctx: { theme: unknown }) => renderInFrame(ext, name, body, mctx.theme, ctx),
          } as unknown as DirectiveMacro;
          out.push(d);
        }
      }
    }
  }
  return out;
}

/** Replace the editor's installed-extension layer from the workspace state. */
export function applyInstalledExtensions(list: readonly InstalledExtensionDTO[], ctx: InstalledContext): string[] {
  return setInstalledMacros(installedMacros(list, ctx));
}
