import { createContext, useCallback, useContext, useState, type ReactNode } from "react";

// The space whose page tree the sidebar shows. Set by PageRoute to the open page's space, by the space
// switcher otherwise, and seeded from localStorage. Not part of the URL.
const KEY = "wks.activeSpace";

interface ActiveSpaceCtx {
  activeSpaceId: string | null;
  setActiveSpaceId: (id: string | null) => void;
}
const Ctx = createContext<ActiveSpaceCtx | null>(null);

export function useActiveSpace(): ActiveSpaceCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error("useActiveSpace must be used within <ActiveSpaceProvider>");
  return c;
}

export function ActiveSpaceProvider({ children }: { children: ReactNode }) {
  const [activeSpaceId, set] = useState<string | null>(() => {
    try {
      return localStorage.getItem(KEY);
    } catch {
      return null;
    }
  });
  const setActiveSpaceId = useCallback((id: string | null) => {
    set(id);
    try {
      if (id) localStorage.setItem(KEY, id);
    } catch {
      /* storage unavailable */
    }
  }, []);
  return <Ctx.Provider value={{ activeSpaceId, setActiveSpaceId }}>{children}</Ctx.Provider>;
}
