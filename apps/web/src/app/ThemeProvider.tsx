import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

// Personal theme: light, dark or system (default). Saved in localStorage and set as <html data-theme>,
// so the CSS tokens and the CodeMirror theme recolour without rebuilding any view.
export type Theme = "light" | "dark" | "system";
const KEY = "wks.theme";
// The user's own accent on this device, overriding the tenant accent. null inherits the tenant accent.
const ACCENT_KEY = "wks.userAccent";

function load(): Theme {
  try {
    const v = localStorage.getItem(KEY);
    return v === "light" || v === "dark" || v === "system" ? v : "system";
  } catch {
    return "system";
  }
}

function loadAccent(): string | null {
  try { return localStorage.getItem(ACCENT_KEY) || null; } catch { return null; }
}

const ThemeContext = createContext<{
  theme: Theme; setTheme: (t: Theme) => void;
  accent: string | null; setAccent: (key: string | null) => void;
}>({
  theme: "system",
  setTheme: () => {},
  accent: null,
  setAccent: () => {},
});

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<Theme>(load);
  const [accent, setAccentState] = useState<string | null>(loadAccent);

  // Set on <html> synchronously on first paint to avoid a flash.
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);


  const setTheme = (t: Theme) => {
    setThemeState(t);
    try { localStorage.setItem(KEY, t); } catch { /* private mode: not persisted */ }
  };

  const setAccent = (key: string | null) => {
    setAccentState(key);
    try { if (key) localStorage.setItem(ACCENT_KEY, key); else localStorage.removeItem(ACCENT_KEY); } catch { /* private mode */ }
  };

  return <ThemeContext.Provider value={{ theme, setTheme, accent, setAccent }}>{children}</ThemeContext.Provider>;
}

export function useTheme() {
  return useContext(ThemeContext);
}
