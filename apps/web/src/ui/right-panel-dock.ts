// Whether a right panel (comments, history, attachments) can dock beside the page body. Below md it
// is a full-screen sheet and from md to lg an overlay, since docking would squeeze the editor. Only a
// docked panel's open state persists. Otherwise it would cover every page opened afterwards.
export const DOCK_PANELS_QUERY = "(min-width: 1024px)"; // Tailwind `lg`, RightPanel's docking cut

export function canDockPanels(): boolean {
  try { return window.matchMedia(DOCK_PANELS_QUERY).matches; } catch { return false; }
}

/** The stored open state of a persisted panel, honoured only where the panel docks. */
export function readPanelOpen(key: string): boolean {
  if (!canDockPanels()) return false;
  try { return localStorage.getItem(key) === "1"; } catch { return false; }
}

/** Store a panel's open state. Opening it on a narrow screen is not a preference and is not stored. */
export function writePanelOpen(key: string, open: boolean): void {
  if (open && !canDockPanels()) return;
  try { localStorage.setItem(key, open ? "1" : "0"); } catch { /* no storage */ }
}
