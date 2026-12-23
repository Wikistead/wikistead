import type { Lang } from "@wikistead/i18n-shared";

// Regional Sarasa Fixed variant for --font-body-vim, loaded only for zh-Hans/ko and only when
// vim-mono is on. The base face (Sarasa Fixed J) is always loaded in main.tsx. Loaded lazily per
// locale, like cjk-fonts.ts, so only users who need the font files fetch them.
const VIM_MONO_FONT_PACKAGES: Partial<Record<Lang, () => Promise<unknown>[]>> = {
  "zh-Hans": () => [import("../assets/fonts/sarasa-fixed-sc.css")],
  ko: () => [import("../assets/fonts/sarasa-fixed-k.css")],
};

const loaded = new Set<Lang>();

/**
 * Called from `applyVimMono(on)` and from `setLang()` (a locale switch while vim-mono is on).
 * Idempotent per language, and a no-op when `on` is false or the locale has no regional variant.
 */
export function loadVimMonoFont(lang: Lang, on: boolean): void {
  if (!on) return;
  if (loaded.has(lang)) return;
  const load = VIM_MONO_FONT_PACKAGES[lang];
  if (!load) return;
  loaded.add(lang);
  for (const p of load()) void p;
}
