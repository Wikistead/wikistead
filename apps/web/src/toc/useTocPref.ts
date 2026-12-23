import { useCallback, useState } from "react";

// Table-of-contents preferences: on/off (default on) and depth (default H3). Stored per device in
// localStorage, so they work for guests too, and apply to every page, like the theme/font preferences.
const ON_KEY = "wks.tocOn";
const DEPTH_KEY = "wks.tocDepth";

function loadOn(): boolean {
  try { return localStorage.getItem(ON_KEY) !== "0"; } catch { return true; } // default ON
}
function loadDepth(): number {
  try {
    const v = Number(localStorage.getItem(DEPTH_KEY));
    return v >= 1 && v <= 6 ? v : 3;
  } catch { return 3; } // default H1–H3
}

export function useTocPref() {
  const [on, setOnState] = useState<boolean>(loadOn);
  const [depth, setDepthState] = useState<number>(loadDepth);
  const setOn = useCallback((v: boolean) => {
    setOnState(v);
    try { localStorage.setItem(ON_KEY, v ? "1" : "0"); } catch { /* private mode */ }
  }, []);
  const setDepth = useCallback((d: number) => {
    setDepthState(d);
    try { localStorage.setItem(DEPTH_KEY, String(d)); } catch { /* private mode */ }
  }, []);
  return { on, setOn, depth, setDepth };
}
