// Every shipped slash-palette command has an explicit icon, never the generic fallback.
import { describe, it, expect } from "vitest";
// ./palette also registers the first-party macros.
import { allPaletteCommandIdsForCoverage } from "./palette";
import { hasExplicitPaletteIcon, paletteIcon } from "./palette-icons";

describe("palette icons cover every shipped command", () => {
  const ids = allPaletteCommandIdsForCoverage();

  it("enumerates built-ins, callout types and layout/diagram/embed macros", () => {
    for (const id of ["macro:note", "macro:info", "macro:tip", "macro:warning", "macro:danger", "page-tags", "insert-template", "page-link"]) {
      expect(ids).toContain(id);
    }
  });

  it("gives every command id an explicit icon", () => {
    const missing = ids.filter((id) => !hasExplicitPaletteIcon(id));
    expect(missing, `command ids without an icon in palette-icons.ts: ${missing.join(", ")}`).toEqual([]);
  });

  it("renders every icon as a theme-following inline svg", () => {
    for (const id of ids) {
      const svg = paletteIcon(id);
      expect(svg.startsWith("<svg")).toBe(true);
      expect(svg).toContain('stroke="currentColor"'); // follows the row theme (light/dark)
      expect(svg).toContain('width="16"');
    }
  });
});
