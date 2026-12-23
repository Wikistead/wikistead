// Format button faces that preview their effect. A separate module with no editor imports: exporting
// this from toolbar.ts closes the toolbar → palette → decorations cycle and crashes the editor at load.
import { paletteIcon } from "./palette-icons";
import type { InlineFormat } from "./commands";

// Link is an icon from the palette's inline SVG set.
export function formatButtonContent(fmt: Pick<InlineFormat, "id" | "symbol">): string | HTMLElement {
  if (fmt.id === "link") {
    const span = document.createElement("span");
    span.className = "lp-btn-icon";
    span.setAttribute("aria-hidden", "true");
    span.innerHTML = paletteIcon("link");
    return span;
  }
  if (fmt.id === "bold" || fmt.id === "italic" || fmt.id === "strike" || fmt.id === "highlight") {
    const span = document.createElement("span");
    span.className = `lp-btn-preview lp-btn-preview-${fmt.id}`;
    span.textContent = fmt.symbol;
    return span;
  }
  return fmt.symbol; // `</>` for inline code stays a glyph
}
