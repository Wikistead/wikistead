import type { Theme } from "./ThemeProvider";

// Branding accent palette. The server stores a preset key (validated against ACCENT_PRESETS) and the colours
// live here. Each preset has light and dark variants and an `fg` text colour for accent fills. Only
// --accent and --accent-fg are overridden. --selection follows from --accent in tokens.css.
type Variant = { accent: string; fg: string };
export const ACCENT_PALETTE: Record<string, { light: Variant; dark: Variant }> = {
  blue:   { light: { accent: "#2563eb", fg: "#ffffff" }, dark: { accent: "#4ea1ff", fg: "#06243f" } },
  indigo: { light: { accent: "#4f46e5", fg: "#ffffff" }, dark: { accent: "#818cf8", fg: "#0b1020" } },
  violet: { light: { accent: "#7c3aed", fg: "#ffffff" }, dark: { accent: "#a78bfa", fg: "#1a0b2e" } },
  green:  { light: { accent: "#16a34a", fg: "#ffffff" }, dark: { accent: "#4ade80", fg: "#052e16" } },
  teal:   { light: { accent: "#0d9488", fg: "#ffffff" }, dark: { accent: "#2dd4bf", fg: "#042f2a" } },
  amber:  { light: { accent: "#d97706", fg: "#ffffff" }, dark: { accent: "#fbbf24", fg: "#2a1a02" } },
  rose:   { light: { accent: "#e11d48", fg: "#ffffff" }, dark: { accent: "#fb7185", fg: "#2a0712" } },
  slate:  { light: { accent: "#475569", fg: "#ffffff" }, dark: { accent: "#94a3b8", fg: "#0a0f1a" } },
};

// The preset keys in display order. Must match ACCENT_PRESETS in @wikistead/types.
export const ACCENT_PRESETS = Object.keys(ACCENT_PALETTE);

// Resolve "system" to the OS preference. Explicit light/dark pass through.
export function resolvedScheme(theme: Theme): "light" | "dark" {
  if (theme !== "system") return theme;
  return typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

// Sets or clears the accent override as inline styles on :root.
export function applyAccent(key: string | null | undefined, theme: Theme): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const preset = key ? ACCENT_PALETTE[key] : undefined;
  if (!preset) {
    root.style.removeProperty("--accent");
    root.style.removeProperty("--accent-fg");
    return;
  }
  const v = preset[resolvedScheme(theme)];
  root.style.setProperty("--accent", v.accent);
  root.style.setProperty("--accent-fg", v.fg);
}
