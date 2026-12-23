import { useSyncExternalStore } from "react";

// Workspace theme. The server validates the keys (THEME_OPTIONS in @wikistead/types, mirrored below), and
// this file maps them to token values set inline on :root, removed to fall back to tokens.css.
export const THEME_OPTIONS = {
  palette: ["neutral", "warm", "cool"],
  font: ["default", "system", "serif"],
  radius: ["default", "sharp", "round"],
  density: ["comfortable", "compact"],
} as const;
export type ThemeAxis = keyof typeof THEME_OPTIONS;
export type TenantTheme = { [A in ThemeAxis]: (typeof THEME_OPTIONS)[A][number] };
export const THEME_AXES = Object.keys(THEME_OPTIONS) as ThemeAxis[];
export const DEFAULT_THEME: TenantTheme = { palette: "neutral", font: "default", radius: "default", density: "comfortable" };

type Tokens = Record<string, string>;
type Scheme = "light" | "dark";

// Surface palettes change only the neutral surface tokens, leaving accent and semantic colors alone.
// `neutral` is tokens.css itself. All --fg / --fg-dim on --bg / --panel / --panel-2 pairs meet WCAG AA
// 4.5:1 in both schemes (checked by theme.test.ts).
export const PALETTES: Record<Exclude<TenantTheme["palette"], "neutral">, Record<Scheme, Tokens>> = {
  warm: {
    light: { "--bg": "#fdfcfa", "--fg": "#292524", "--fg-dim": "#685f58", "--panel": "#f6f3ee", "--panel-2": "#ece7e0", "--panel-3": "#e1dbd2", "--border": "#dcd5cc" },
    dark: { "--bg": "#1c1917", "--fg": "#ece8e3", "--fg-dim": "#a8a29e", "--panel": "#24201d", "--panel-2": "#2e2925", "--panel-3": "#3b3530", "--border": "#3f3934" },
  },
  cool: {
    light: { "--bg": "#fbfcfe", "--fg": "#0f172a", "--fg-dim": "#566176", "--panel": "#f2f5f9", "--panel-2": "#e6ecf3", "--panel-3": "#dae2ec", "--border": "#d3dce7" },
    dark: { "--bg": "#0f141b", "--fg": "#e2e8f0", "--fg-dim": "#94a3b8", "--panel": "#161d26", "--panel-2": "#1e2732", "--panel-3": "#283342", "--border": "#2c3746" },
  },
};

// Local font stacks only: font-src is 'self' data:, so no third-party font host is contacted.
const FONTS: Record<Exclude<TenantTheme["font"], "default">, Tokens> = {
  system: { "--font": 'system-ui, -apple-system, "Segoe UI", "Hiragino Sans", "Yu Gothic UI", "Noto Sans JP", sans-serif' },
  // Prose only. UI chrome stays sans.
  serif: { "--font-body": '"Noto Serif JP", "Hiragino Mincho ProN", "Yu Mincho", "Source Han Serif", Georgia, "Times New Roman", serif' },
};

// Tailwind v4's rounded-sm/md/lg read the same --radius-* names tokens.css defines, so these reach both.
const RADII: Record<Exclude<TenantTheme["radius"], "default">, Tokens> = {
  sharp: { "--radius-sm": "2px", "--radius-md": "3px", "--radius-lg": "4px" },
  round: { "--radius-sm": "6px", "--radius-md": "10px", "--radius-lg": "14px" },
};

// Compact scales only the --space-* tokens. Never set Tailwind's --spacing here: icon sizes and the
// 44px touch targets (`size-11`, `min-h-11`) derive from it (checked by theme.test.ts).
const DENSITIES: Record<Exclude<TenantTheme["density"], "comfortable">, Tokens> = {
  compact: {
    "--space-1": "3.5px", "--space-2": "7px", "--space-3": "10.5px", "--space-4": "14px", "--space-5": "21px", "--space-6": "28px",
  },
};

/** Every custom property a theme may set. All are cleared before applying a new theme. */
export const THEME_PROPERTIES: readonly string[] = [...new Set([
  ...Object.values(PALETTES).flatMap((p) => [...Object.keys(p.light), ...Object.keys(p.dark)]),
  ...Object.values(FONTS).flatMap(Object.keys),
  ...Object.values(RADII).flatMap(Object.keys),
  ...Object.values(DENSITIES).flatMap(Object.keys),
])];

/** The token values a theme sets for one scheme. Unknown keys contribute nothing (fall back to tokens.css). */
export function themeTokens(theme: Partial<TenantTheme> | null | undefined, scheme: Scheme): Tokens {
  if (!theme) return {};
  const lookup = <T extends object>(table: T, key: unknown): Tokens | undefined =>
    typeof key === "string" && Object.prototype.hasOwnProperty.call(table, key) ? (table as Record<string, Tokens>)[key] : undefined;
  return {
    ...(lookup(PALETTES, theme.palette) as Record<Scheme, Tokens> | undefined)?.[scheme],
    ...lookup(FONTS, theme.font),
    ...lookup(RADII, theme.radius),
    ...lookup(DENSITIES, theme.density),
  };
}

/** Apply (or, with null, clear) a theme on :root for the resolved scheme. */
export function applyTenantTheme(theme: Partial<TenantTheme> | null | undefined, scheme: Scheme): void {
  if (typeof document === "undefined") return;
  const style = document.documentElement.style;
  for (const p of THEME_PROPERTIES) style.removeProperty(p);
  for (const [p, v] of Object.entries(themeTokens(theme, scheme))) style.setProperty(p, v);
}

// Unsaved preview from the admin screen. BrandingApplier uses it instead of the stored theme until
// it is cleared.
let preview: TenantTheme | null = null;
const listeners = new Set<() => void>();
export function setThemePreview(next: TenantTheme | null): void {
  preview = next;
  for (const l of listeners) l();
}
export function useThemePreview(): TenantTheme | null {
  return useSyncExternalStore(
    (l) => { listeners.add(l); return () => { listeners.delete(l); }; },
    () => preview,
    () => null,
  );
}
