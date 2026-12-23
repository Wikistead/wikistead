import type { Lang } from "@wikistead/i18n-shared";

// Noto Sans SC and KR load on demand for their locale: their @font-face rules alone would add about
// 227 KB gzip to the entry CSS. Noto Sans JP is imported unconditionally in main.tsx. Both use the
// vendored CSS with patched overlap flags (see main.tsx).
const CJK_FONT_PACKAGES: Partial<Record<Lang, () => Promise<unknown>[]>> = {
  "zh-Hans": () => [import("../assets/fonts/noto-sans-sc/noto-sans-sc.css")],
  ko: () => [import("../assets/fonts/noto-sans-kr/noto-sans-kr.css")],
};

const loaded = new Set<Lang>();

// Called at startup and from setLang() on every language switch (no reload). Idempotent per language.
export function loadCjkFont(lang: Lang): void {
  if (loaded.has(lang)) return;
  const load = CJK_FONT_PACKAGES[lang];
  if (!load) return;
  loaded.add(lang);
  for (const p of load()) void p;
}
