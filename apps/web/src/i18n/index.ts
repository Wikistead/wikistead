import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import en from "./locales/en.json";
import { LANGS, isKnownLang, type Lang } from "@wikistead/i18n-shared";
import { loadCjkFont } from "./cjk-fonts";
import { loadVimMonoFont } from "./vim-mono-fonts";

// The active language is resolved at startup (stored choice, then browser locale, then English)
// and can be switched at runtime. LANGS is shared with the server's mail locale resolver.
export { LANGS };
export type { Lang };
const KEY = "wks.lang";

export function detectLang(): Lang {
  try {
    const stored = localStorage.getItem(KEY);
    if (isKnownLang(stored)) return stored;
  } catch { /* private mode → fall through */ }
  // First visit: an exact tag match first (so "pt-BR" wins over a subtag guess), then a primary-subtag
  // match ("de-AT" → "de"), else English.
  const nav = (typeof navigator !== "undefined" ? navigator.language : "").toLowerCase();
  const subtag = (s: string) => s.toLowerCase().split("-")[0];
  const list = LANGS as readonly string[];
  return (list.find((l) => l.toLowerCase() === nav) ??
    list.find((l) => subtag(l) === subtag(nav))) as Lang | undefined ?? "en";
}

const initial = detectLang();
if (typeof document !== "undefined") document.documentElement.lang = initial;
loadCjkFont(initial);

// Only English (the fallback) is in the entry chunk. The other catalogs (~1.3MB together) are loaded
// per language. Tests load them eagerly so a synchronous `changeLanguage("ja")` works.
type Catalog = Record<string, unknown>;
const eagerCatalogs: Record<string, Catalog> = import.meta.env.MODE === "test"
  ? import.meta.glob<Catalog>("./locales/*.json", { eager: true, import: "default" })
  : {};
const lazyCatalogs: Record<string, () => Promise<Catalog>> = import.meta.env.MODE === "test"
  ? {}
  : import.meta.glob<Catalog>(["./locales/*.json", "!./locales/en.json"], { import: "default" });

const resources: Record<string, { translation: Catalog }> = { en: { translation: en as Catalog } };
for (const [file, cat] of Object.entries(eagerCatalogs)) {
  resources[file.slice("./locales/".length, -".json".length)] = { translation: cat };
}

const loading = new Map<string, Promise<void>>();
/** Resolves once `lng`'s catalog is registered (at once for English or an already-loaded one). */
export function ensureLang(lng: string): Promise<void> {
  if (i18n.hasResourceBundle(lng, "translation")) return Promise.resolve();
  let p = loading.get(lng);
  if (!p) {
    const load = lazyCatalogs[`./locales/${lng}.json`];
    p = load
      ? load()
        .then((cat) => { i18n.addResourceBundle(lng, "translation", cat, true, true); })
        // A failed chunk load (deploy skew, offline) leaves the English fallback, so forget the attempt
        // so a later switch can retry.
        .catch(() => { loading.delete(lng); })
      : Promise.resolve();
    loading.set(lng, p);
  }
  return p;
}

void i18n.use(initReactI18next).init({
  resources,
  // The other catalogs arrive via addResourceBundle (see ensureLang). There is no backend.
  partialBundledLanguages: true,
  lng: initial,
  fallbackLng: "en",
  interpolation: { escapeValue: false }, // React already escapes
});

/** Settles when the startup language's catalog is loaded. main.tsx renders after it to avoid an
 * English first frame. */
export const i18nReady: Promise<void> = ensureLang(initial).then(() => {
  // init() ran before the bundle existed. Re-resolve so every t() reads the now-registered catalog.
  if (initial !== "en" && i18n.hasResourceBundle(initial, "translation")) return i18n.changeLanguage(initial).then(() => undefined);
});

// Switch language at runtime and persist the choice (+ keep <html lang> in sync).
export function setLang(lng: Lang): void {
  // A loaded catalog switches synchronously. One still on the wire switches once it arrives.
  if (i18n.hasResourceBundle(lng, "translation")) void i18n.changeLanguage(lng);
  else void ensureLang(lng).then(() => i18n.changeLanguage(lng));
  try { localStorage.setItem(KEY, lng); } catch { /* private mode */ }
  if (typeof document !== "undefined") document.documentElement.lang = lng;
  loadCjkFont(lng);
  // `applyVimMono` only fires when `data-vim-mono` changes, so a locale switch must load the font
  // itself. Reads the same attribute off <html> as that hook.
  if (typeof document !== "undefined") {
    loadVimMonoFont(lng, document.documentElement.hasAttribute("data-vim-mono"));
  }
}

export default i18n;
