import { asMacroSource, type FenceMacro, type MacroContext } from "../../../editor/macros/registry";
import { mermaidHtmlRender } from "@wikistead/extensions";
import { FIGURE_SCROLL_CLASS, markFigure } from "../../../editor/macros/figure";
import { applyIntrinsicSvgSize } from "../../../editor/macros/svg-intrinsic-size";
import { mountSourceEditor } from "../../../editor/macros/source-editor";
import { macroDisplayName, showPlaceholder } from "../../../editor/macros/placeholder";
import { renderWhenReady } from "../../../editor/macros/render-when-ready";
import { trackSize } from "../../../ui/loading-block";

// ```mermaid renders a diagram. The editor reaches it only through the registry.

// Palette glyph (lucide Workflow, ISC): connected nodes. Trusted constant SVG, no user input.
const WORKFLOW_ICON =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="19" r="2"/><path d="M12 7v4"/><path d="M12 11 6 17"/><path d="m12 11 6 6"/></svg>';

let seq = 0;
const nextId = () => `wks-mermaid-${seq++}`;

// Bounded LRU of rendered SVGs keyed on theme + code, because CM6 destroys widgets that leave the
// viewport. Width-0 renders (hidden tabs) are not stored.
const SVG_CACHE_MAX = 60;
const svgCache = new Map<string, string>();
function svgCacheGet(key: string): string | undefined {
  const v = svgCache.get(key);
  if (v !== undefined) { svgCache.delete(key); svgCache.set(key, v); } // LRU touch (move to most-recent)
  return v;
}
function svgCacheSet(key: string, svg: string): void {
  svgCache.delete(key);
  svgCache.set(key, svg);
  while (svgCache.size > SVG_CACHE_MAX) { const oldest = svgCache.keys().next().value; if (oldest === undefined) break; svgCache.delete(oldest); }
}

// Lazy-loaded to keep mermaid out of the main bundle. `securityLevel: "strict"` makes mermaid
// sanitize its SVG output, so diagram text cannot inject script through the innerHTML below.
const mermaidTheme = (theme: MacroContext["theme"]): "dark" | "default" => (theme === "dark" ? "dark" : "default");
// Without suppressErrorRendering, mermaid appends an error diagram to the body on every failed
// render. We show our own error message instead.
const mermaidConfig = (theme: MacroContext["theme"]) =>
  ({ startOnLoad: false, securityLevel: "strict" as const, suppressErrorRendering: true, theme: mermaidTheme(theme) });
let mermaidP: Promise<typeof import("mermaid")["default"]> | null = null;
let initedTheme: "dark" | "default" | null = null;
// mermaid's theme is global state set by initialize(), so re-initialize whenever the requested theme
// changes. The theme is page-wide, so all diagrams share it at any moment.
function loadMermaid(theme: MacroContext["theme"]) {
  if (!mermaidP) {
    mermaidP = import("mermaid").then(({ default: mermaid }) => {
      mermaid.initialize(mermaidConfig(theme));
      initedTheme = mermaidTheme(theme);
      return mermaid;
    });
    mermaidP.catch(() => { mermaidP = null; }); // the next attempt downloads it again
  }
  return mermaidP.then((mermaid) => {
    const want = mermaidTheme(theme);
    if (initedTheme !== want) {
      mermaid.initialize(mermaidConfig(theme)); // follow a theme switch
      initedTheme = want;
    }
    return mermaid;
  });
}

// Without a container, mermaid 11 appends its measuring node to document.body and flashes the
// scrollbar. Each render gets its own hidden sandbox with a real width (mermaid clears it, so it
// cannot be shared).
async function renderMermaidOffscreen(
  mermaid: Awaited<ReturnType<typeof loadMermaid>>,
  id: string,
  code: string,
  width: number,
): Promise<{ svg: string }> {
  const sandbox = document.createElement("div");
  const w = Math.max(1, Math.round(width) || document.body.clientWidth || 800);
  sandbox.style.cssText = `position:fixed;left:-10000px;top:0;width:${w}px;visibility:hidden;pointer-events:none`;
  document.body.appendChild(sandbox);
  try {
    return await mermaid.render(id, code, sandbox);
  } finally {
    sandbox.remove(); // disposes mermaid's temp measuring node with it
  }
}

export const mermaidMacro: FenceMacro = {
  kind: "fence",
  lang: "mermaid",
  // Exported HTML carries the diagram source without a rendered SVG, so the export is a degradation.
  // The `.md` still round-trips verbatim.
  exportFidelity: "degrade",
  foldable: false, // no collapse button on a rendered diagram
  diagram: true, // a rendered diagram takes the shared alignment setting
  capabilities: ["theme"], // the same list as its manifest, reading only the theme
  summary: () => "Mermaid diagram",
  slash: { labelKey: "palette.mermaid", keywords: "diagram flowchart graph chart mermaid", insert: "```mermaid\n\n```", caret: 11, icon: WORKFLOW_ICON },
  liveRender(body, ctx) {
    const el = document.createElement("div");
    el.className = "cm-lp-macro cm-lp-mermaid";
    el.setAttribute("data-testid", "macro-mermaid");
    const code = body.trim();
    // An empty diagram would otherwise render as a blank box.
    if (!code) { el.classList.add("cm-lp-macro-empty"); showPlaceholder(el, mermaidMacro, "empty-edit"); return el; }
    // Render into a child of `el`. When nested in columns/tabs, the hover edit
    // button is appended to `el`, and an async innerHTML write would remove it.
    const fig = document.createElement("div");
    fig.className = `cm-lp-mermaid-fig ${FIGURE_SCROLL_CLASS}`;
    el.appendChild(fig);
    // Cache key is (theme + code).
    const cacheKey = `${ctx.theme ?? "light"}\x00${code}`;
    // Text measures as 0 inside a display:none tab panel, so repaint once a real width appears.
    let paintedWidth = 0; // the width the current SVG was laid out at (0 = never at a real width)
    let painting = false;
    const showSvg = (svg: string) => {
      fig.removeAttribute("data-wks-placeholder");
      fig.innerHTML = svg; // sanitized by mermaid (securityLevel: strict)
      applyIntrinsicSvgSize(fig, { readableFloor: true });
      markFigure(el, { name: () => macroDisplayName(mermaidMacro) });
    };
    const paint = () => {
      if (painting) return;
      painting = true;
      const id = nextId(); // fresh id per paint so a re-paint can't collide with the previous svg's id
      // Read the width before the await: after it, a fast scroll may have detached the widget and
      // dropped clientWidth to 0, which would skip caching a good render.
      const renderWidth = el.clientWidth;
      renderWhenReady(fig, {
        macro: mermaidMacro,
        key: `mermaid:${code}`,
        load: () => loadMermaid(ctx.theme),
        keep: () => !!fig.querySelector("svg"),
        draw: async (mermaid) => {
          try {
            // Measure in an off-flow sandbox at the element's real width, so the window never overflows.
            const { svg } = await renderMermaidOffscreen(mermaid, id, code, renderWidth);
            showSvg(svg);
            paintedWidth = renderWidth;
            if (renderWidth > 0) svgCacheSet(cacheKey, svg); // cache any real-width render for scroll re-entry
          } finally {
            painting = false; // the sandbox (with mermaid's temp node) is disposed inside renderMermaidOffscreen
          }
        },
        invalid: () => {
          el.classList.add("cm-lp-macro-error");
          showPlaceholder(fig, mermaidMacro, "invalid"); // in-macro only (see suppressErrorRendering)
        },
      });
    };
    // On a cache hit, inject the SVG synchronously and mark it painted so the ResizeObserver does not
    // repaint it.
    const cached = svgCacheGet(cacheKey);
    if (cached) {
      showSvg(cached); // the cached markup is the raw mermaid output too
      paintedWidth = el.clientWidth || 1;
    } else {
      paint();
    }
    trackSize(fig, `mermaid:${code}`);
    const ro = new ResizeObserver(() => { if (paintedWidth === 0 && el.clientWidth > 0) paint(); });
    ro.observe(el);
    return el;
  },
  // Inline editor (edit button or Ctrl+Enter): source pane plus a live preview. Saves on blur, not
  // per keystroke, because each save re-mounts this widget and would reset the editor mid-typing.
  editUI: {
    present: "inline",
    mount(container, source, ctx, save, editEnv) {
      const wrap = document.createElement("div");
      wrap.className = "cm-lp-mermaid-edit";
      // A CM6 mini-editor that commits via `save` on blur only. See source-editor.ts.
      const src = document.createElement("div");
      src.className = "cm-lp-mermaid-edit-src";
      const preview = document.createElement("div");
      preview.className = "cm-lp-mermaid cm-lp-mermaid-edit-preview";
      preview.setAttribute("data-testid", "mermaid-edit-preview");
      let gen = 0; // guards against a stale async render landing after a newer edit
      let debounce: ReturnType<typeof setTimeout> | undefined;
      const applyRender = (code: string) => {
        const trimmed = code.trim();
        // Show a hint instead of a blank pane for an empty body.
        if (!trimmed) { preview.style.minHeight = ""; showPlaceholder(preview, mermaidMacro, "empty-edit"); return; }
        const myId = nextId();
        const mine = ++gen;
        // Hold the current height while re-rendering so an invalid diagram mid-typing does not
        // collapse the pane and make it flicker.
        const held = preview.offsetHeight;
        if (held > 0) preview.style.minHeight = `${held}px`;
        renderWhenReady(preview, {
          macro: mermaidMacro,
          key: `mermaid:${trimmed}`,
          load: () => loadMermaid(ctx.theme),
          // A later render keeps the previous drawing meanwhile.
          keep: () => !!preview.querySelector("svg"),
          stale: () => mine !== gen,
          draw: async (mermaid) => {
            // Off-flow sandbox, as above.
            const { svg } = await renderMermaidOffscreen(mermaid, myId, trimmed, preview.clientWidth);
            if (mine !== gen) return;
            preview.removeAttribute("data-wks-placeholder");
            preview.innerHTML = svg;
            applyIntrinsicSvgSize(preview);
            preview.style.minHeight = ""; // release the held height once the new size is in
          },
          // Keeps min-height, so the pane does not collapse.
          invalid: () => showPlaceholder(preview, mermaidMacro, "invalid"),
        });
      };
      // Debounce so typing produces one render after a pause.
      const renderPreview = (code: string) => {
        if (debounce != null) clearTimeout(debounce);
        debounce = setTimeout(() => applyRender(code), 150);
      };
      wrap.append(src, preview);
      container.appendChild(wrap);
      // The host provides the source editor (kind "code"), so vim and other settings are configured
      // in one place. Falls back to the local helper when no host provides one (unit tests).
      const editor = editEnv?.mountSurface?.({
        parent: src,
        doc: asMacroSource(source),
        kind: "code",
        testid: "mermaid-edit-src",
        onInput: (v) => renderPreview(v), // local live preview, no doc write
        onCommit: (v) => save(v), // one offset-invariant Y.Text edit, on blur
      }) ?? mountSourceEditor({
        parent: src,
        doc: source,
        dark: ctx.theme === "dark",
        vim: editEnv?.vim,
        testid: "mermaid-edit-src",
        onInput: (v) => renderPreview(v),
        onCommit: (v) => save(asMacroSource(v)),
      });
      applyRender(source); // initial render is immediate (no debounce) so the preview shows on mount
      const focus = setTimeout(() => editor.focus(), 0);
      return {
        handlesEscape: () => editor.inVimInsert(), // first Escape = vim insert→normal (no exit yet)
        destroy() { clearTimeout(focus); if (debounce != null) clearTimeout(debounce); gen++; editor.destroy(); wrap.remove(); },
      };
    },
  },
  // Server-side export: the escaped source in a <pre class="mermaid">, which mermaid-enabled
  // viewers render and others show as code.
  htmlRender: mermaidHtmlRender,
};
