/**
 * Top clearance the overlay title band needs from scrolled content: `--wks-band-clear` if set (0 where
 * the band scrolls away), else `fallback`, else the band height `--wks-band-h`, else 0.
 */
export function bandClearancePx(el: Element, fallback?: () => number): number {
  const style = getComputedStyle(el);
  const read = (name: string): number | null => {
    const raw = style.getPropertyValue(name).trim();
    if (!raw.endsWith("px")) return null;
    const px = parseFloat(raw);
    return Number.isFinite(px) ? px : null;
  };
  return read("--wks-band-clear") ?? (fallback ? fallback() : read("--wks-band-h") ?? 0);
}
