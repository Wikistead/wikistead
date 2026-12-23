import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { loadVimMonoFont } from "../i18n/vim-mono-fonts";
import type { Lang } from "@wikistead/i18n-shared";

// A single toggle: whether turning vim on also switches the prose to a monospace grid. There is no named
// font picker, since a named face may lack glyphs for some languages. On by default.
//
// It sets one attribute on <html>, `data-vim-mono`, when vim is on and this is kept. tokens.css decides
// which surfaces and fonts that affects.
const KEY = "wks.vimMono";

function load(): boolean {
  try {
    const v = localStorage.getItem(KEY);
    return v === null ? true : v === "1"; // absent: default on
  } catch {
    return true; // storage unavailable: default
  }
}

/** Sets or removes the vim-mono marker. Exported for tests and the editor. */
export function applyVimMono(on: boolean): void {
  const root = document.documentElement;
  if (on) root.setAttribute("data-vim-mono", "");
  else root.removeAttribute("data-vim-mono");
  // Every `data-vim-mono` change goes through here: load the locale's Sarasa Fixed variant if any.
  // `setLang()` handles a locale change while already in vim-mono mode.
  loadVimMonoFont(root.lang as Lang, on);
}

/**
 * Recomputes the marker from vim on (keymap), editing (route, so it applies only while editing, as the
 * grid is harder to read) and the stored toggle. Each input marks <html> and calls this, in any order.
 */
export function refreshVimMono(): void {
  const root = document.documentElement;
  applyVimMono(root.hasAttribute("data-vim-on") && root.hasAttribute("data-editing") && vimMonoEnabled());
}

/** The route's half: whether an editable surface is currently mounted. */
export function reflectEditing(on: boolean): void {
  const root = document.documentElement;
  if (on) root.setAttribute("data-editing", "");
  else root.removeAttribute("data-editing");
  refreshVimMono();
}

const FontContext = createContext<{ vimMono: boolean; setVimMono: (v: boolean) => void }>({
  vimMono: true,
  setVimMono: () => {},
});

export function FontProvider({ children }: { children: ReactNode }) {
  const [vimMono, setState] = useState<boolean>(load);

  // Recompute so a settings change applies immediately while editing.
  useEffect(() => { refreshVimMono(); }, [vimMono]);

  const setVimMono = (v: boolean) => {
    setState(v);
    try { localStorage.setItem(KEY, v ? "1" : "0"); } catch { /* private mode: not persisted */ }
  };

  return <FontContext.Provider value={{ vimMono, setVimMono }}>{children}</FontContext.Provider>;
}

export function useVimMono() {
  return useContext(FontContext);
}

/** Whether the toggle is on. Read outside React by the editor's vim toggle. */
export function vimMonoEnabled(): boolean {
  return load();
}
