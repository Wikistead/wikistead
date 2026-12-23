// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { THEME_OPTIONS as SERVER_OPTIONS } from "../../../../packages/types/src/index";
import { DEFAULT_THEME, THEME_OPTIONS, PALETTES, THEME_PROPERTIES, applyTenantTheme, themeTokens, setThemePreview, type TenantTheme } from "./theme";

const branding: { data: { accentKey: null; theme: TenantTheme | null } } = { data: { accentKey: null, theme: null } };
vi.mock("../data/queries", () => ({ useBranding: () => branding }));
const { BrandingApplier } = await import("./BrandingApplier");

const root = () => document.documentElement.style;
const lum = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05); };

beforeEach(() => { for (const p of THEME_PROPERTIES) root().removeProperty(p); setThemePreview(null); branding.data.theme = null; });

describe("the theme's keys", () => {
  it("match the server's allowlist", () => {
    expect(THEME_OPTIONS).toEqual(SERVER_OPTIONS);
  });

  it("every palette meets WCAG AA for --fg and --fg-dim on all surfaces", () => {
    let measured = 0;
    for (const [name, schemes] of Object.entries(PALETTES)) {
      for (const [scheme, tk] of Object.entries(schemes)) {
        for (const fg of ["--fg", "--fg-dim"]) {
          for (const bg of ["--bg", "--panel", "--panel-2"]) {
            expect(contrast(tk[fg]!, tk[bg]!), `${name}.${scheme} ${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
            measured++;
          }
        }
      }
    }
    expect(measured).toBe(Object.keys(PALETTES).length * 2 * 6);
  });

  it("ignores unknown keys", () => {
    expect(themeTokens({ palette: "neon" as never, radius: "toString" as never }, "light")).toEqual({});
  });
});

describe("compact density keeps icon sizes and touch hit areas", () => {
  // Tailwind derives size-* icons and 44px touch targets from --spacing, so check every combination.
  const combos: TenantTheme[] = [];
  for (const palette of THEME_OPTIONS.palette) for (const font of THEME_OPTIONS.font)
    for (const radius of THEME_OPTIONS.radius) for (const density of THEME_OPTIONS.density) combos.push({ palette, font, radius, density });

  it("no theme sets Tailwind's --spacing", () => {
    expect(combos).toHaveLength(54);
    for (const c of combos) for (const scheme of ["light", "dark"] as const) {
      const keys = Object.keys(themeTokens(c, scheme));
      expect(keys.filter((k) => k === "--spacing" || k.startsWith("--spacing-") || k.startsWith("--size")), JSON.stringify(c)).toEqual([]);
    }
    expect(THEME_PROPERTIES).not.toContain("--spacing");
  });

  it("compact changes only --space-* tokens", () => {
    const compact = themeTokens({ ...DEFAULT_THEME, density: "compact" }, "light");
    expect(Object.keys(compact).length).toBeGreaterThan(0);
    for (const k of Object.keys(compact)) expect(k).toMatch(/^--space-\d$/);
    applyTenantTheme({ ...DEFAULT_THEME, density: "compact" }, "light");
    expect(root().getPropertyValue("--space-1")).toBe("3.5px");
    expect(root().getPropertyValue("--spacing")).toBe("");
  });
});

describe("applying a theme on :root", () => {
  it("applies all axes and clears them with null", () => {
    applyTenantTheme({ palette: "warm", font: "serif", radius: "round", density: "compact" }, "dark");
    expect(root().getPropertyValue("--bg")).toBe(PALETTES.warm.dark["--bg"]);
    expect(root().getPropertyValue("--font-body")).toContain("serif");
    expect(root().getPropertyValue("--radius-lg")).toBe("14px");
    expect(root().getPropertyValue("--space-4")).toBe("14px");
    applyTenantTheme(null, "dark");
    for (const p of THEME_PROPERTIES) expect(root().getPropertyValue(p), p).toBe("");
  });

  it("switching themes clears the previous values", () => {
    applyTenantTheme({ palette: "cool", font: "system", radius: "sharp", density: "compact" }, "light");
    applyTenantTheme({ palette: "neutral", font: "default", radius: "default", density: "comfortable" }, "light");
    for (const p of THEME_PROPERTIES) expect(root().getPropertyValue(p), p).toBe("");
  });

  it("BrandingApplier applies the theme, prefers the preview, and clears on null", async () => {
    const host = document.createElement("div");
    const r = createRoot(host);
    branding.data.theme = { palette: "cool", font: "default", radius: "default", density: "comfortable" };
    await act(async () => { r.render(createElement(BrandingApplier)); });
    expect(root().getPropertyValue("--fg")).toMatch(new RegExp(`${PALETTES.cool.light["--fg"]}|${PALETTES.cool.dark["--fg"]}`));

    await act(async () => { setThemePreview({ palette: "warm", font: "default", radius: "round", density: "comfortable" }); });
    expect(root().getPropertyValue("--radius-lg")).toBe("14px");
    expect(root().getPropertyValue("--fg")).toMatch(new RegExp(`${PALETTES.warm.light["--fg"]}|${PALETTES.warm.dark["--fg"]}`));

    await act(async () => { setThemePreview(null); });
    expect(root().getPropertyValue("--radius-lg")).toBe("");

    // e.g. after a downgrade.
    branding.data = { accentKey: null, theme: null };
    await act(async () => { r.render(createElement(BrandingApplier)); });
    for (const p of THEME_PROPERTIES) expect(root().getPropertyValue(p), p).toBe("");
    await act(async () => { r.unmount(); });
  });
});
