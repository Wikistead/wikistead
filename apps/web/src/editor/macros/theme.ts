import type { MacroTheme } from "./registry";

// Concrete light/dark for a macro render, from <html data-theme> or the OS. Print forces light:
// diagrams bake the theme into pixels, so `data-theme` alone isn't enough. dispatchMacroRender
// captures `ctx.theme` synchronously while the override is active.
let themeOverride: MacroTheme | null = null;
export function withMacroTheme<T>(theme: MacroTheme, fn: () => T): T {
  const prev = themeOverride;
  themeOverride = theme;
  try { return fn(); } finally { themeOverride = prev; }
}

export function currentMacroTheme(): MacroTheme {
  if (themeOverride) return themeOverride;
  const t = document.documentElement.dataset.theme;
  if (t === "dark") return "dark";
  if (t === "light") return "light";
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}
