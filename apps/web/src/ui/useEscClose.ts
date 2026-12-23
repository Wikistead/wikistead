import { useEffect } from "react";

// Closes a side panel (comments, history) on Escape, unless the editor owns the key (vim, palette,
// context menu) or another handler such as a dialog consumed it. Outside clicks do not close, since
// the panels are used while reading. Pass a stable callback.
export function useEscClose(onClose: () => void): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const active = document.activeElement as Element | null;
      if (active?.closest(".cm-editor")) return; // the editor owns Esc
      onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
}
