// Enlargeable figures: a `.cm-lp-figure` box with one svg or <img> and an "enlarge" button;
// figure-clicks.ts handles clicks on the drawing.
import i18n from "../../i18n";
import { ICON_EXPAND } from "./md-render";
import { openFigureViewer, type ViewerOptions } from "./figure-viewer";

export const FIGURE_CLASS = "cm-lp-figure";
/** Scroll box for wide drawings that keeps the button in the visible corner. */
export const FIGURE_SCROLL_CLASS = "cm-lp-figure-scroll";
/** On the editor root while its state is read-only (figure-clicks.ts). */
export const READONLY_CLASS = "cm-lp-readonly";
const BUTTON_CLASS = "cm-lp-figure-enlarge";

interface FigureSource { name: () => string; refresh?: ViewerOptions["refresh"] }
const sources = new WeakMap<Element, FigureSource>();

const drawingOf = (host: Element): SVGElement | HTMLImageElement | null =>
  host instanceof HTMLImageElement
    ? host
    : host.querySelector<SVGElement | HTMLImageElement>(`:scope > .${FIGURE_SCROLL_CLASS} > svg, :scope > img`);

/** Make `host` enlargeable. Idempotent across re-paints. */
export function markFigure(host: HTMLElement, source: FigureSource): void {
  sources.set(host, source);
  const drawing = drawingOf(host);
  if (drawing instanceof SVGElement) hardenSvgLinks(drawing);
  if (host instanceof HTMLImageElement) return; // no room on inline thumbnails
  // Read-only: let the browser handle the press, or CodeMirror replaces the user's text selection.
  if (!host.classList.contains(FIGURE_CLASS)) {
    host.addEventListener("mousedown", (e) => { if (host.closest(".cm-editor")?.classList.contains(READONLY_CLASS)) e.stopPropagation(); });
  }
  host.classList.add(FIGURE_CLASS);
  let button = host.querySelector<HTMLButtonElement>(`:scope > .${BUTTON_CLASS}`);
  if (!button) {
    button = document.createElement("button");
    button.type = "button";
    button.className = BUTTON_CLASS;
    button.setAttribute("data-testid", "figure-enlarge");
    button.innerHTML = ICON_EXPAND; // constant
    // Don't move the caret.
    button.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
    button.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); openFigure(host); });
    host.appendChild(button);
  }
  const label = i18n.t("macro.figure.enlarge", { name: source.name() });
  button.setAttribute("aria-label", label);
  button.dataset.tip = label;
}

/** Open the viewer. False when there is nothing to show yet. */
export function openFigure(host: HTMLElement): boolean {
  const source = sources.get(host);
  const drawing = drawingOf(host);
  if (!source || !drawing) return false;
  if (drawing instanceof HTMLImageElement && !(drawing.naturalWidth > 0)) return false;
  openFigureViewer(drawing, source.name(), {
    refresh: source.refresh,
    returnTo: host instanceof HTMLImageElement ? host : host.querySelector<HTMLElement>(`:scope > .${BUTTON_CLASS}`),
  });
  return true;
}

export const isFigure = (el: Element): boolean => sources.has(el);

// Diagram links are user-authored: same scheme rule as page links, opening in a new tab.
const XLINK = "http://www.w3.org/1999/xlink";
export function hardenSvgLinks(svg: SVGElement): void {
  for (const a of Array.from(svg.querySelectorAll("a"))) {
    const href = (a.getAttribute("href") ?? a.getAttributeNS(XLINK, "href") ?? a.getAttribute("xlink:href") ?? "").trim();
    // URL parsing drops whitespace and control characters, so they must not hide a scheme.
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(href.replace(/[\u0000-\u0020]/g, ""))?.[1]?.toLowerCase();
    const ok = href !== "" && (scheme === undefined || scheme === "http" || scheme === "https" || scheme === "mailto");
    a.removeAttributeNS(XLINK, "href");
    a.removeAttribute("xlink:href");
    if (!ok) { a.removeAttribute("href"); a.removeAttribute("target"); continue; }
    a.setAttribute("href", href);
    a.setAttribute("target", "_blank");
    a.setAttribute("rel", "noopener noreferrer nofollow");
  }
}
