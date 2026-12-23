// Give a diagram SVG an intrinsic width from its viewBox, else `width="100%"` collapses to 300px in
// the flex wrap. `max-width` is inline because Mermaid writes its own.
// `readableFloor` (Mermaid) stops shrinking at MIN_READABLE_SCALE and scrolls instead.
export function applyIntrinsicSvgSize(root: HTMLElement | SVGElement | null | undefined, opts: { readableFloor?: boolean } = {}): void {
  if (!root) return;
  const svg = root instanceof SVGSVGElement ? root : root.querySelector?.("svg");
  if (!svg) return;
  const width = intrinsicWidthOf(svg);
  if (width == null || !(width > 0)) return;
  svg.setAttribute("width", String(width));
  svg.style.maxWidth = "100%";
  svg.style.height = "auto";
  // A custom property so only the editor applies it. Print and export still fit the page.
  if (opts.readableFloor || isCoarsePointer()) svg.style.setProperty(FLOOR_VAR, `${Math.round(width * MIN_READABLE_SCALE)}px`);
}

export const FLOOR_VAR = "--wks-figure-min-width";
// Keeps Mermaid's 16-unit labels around 11px.
export const MIN_READABLE_SCALE = 0.7;
function isCoarsePointer(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.("(pointer: coarse)").matches;
}

// viewBox width, else inline max-width.
function intrinsicWidthOf(svg: SVGElement): number | null {
  const viewBox = svg.getAttribute("viewBox");
  if (viewBox) {
    const parts = viewBox.split(/[\s,]+/).map(Number);
    if (parts.length === 4 && parts.every((n) => Number.isFinite(n)) && parts[2]! > 0) return parts[2]!;
  }
  const declared = svg.style.maxWidth || svg.getAttribute("width") || "";
  const px = /^([\d.]+)px$/.exec(declared.trim());
  return px ? Number(px[1]) : null;
}
