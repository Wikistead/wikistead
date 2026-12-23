import type { DisplayMode } from "../editor/live-preview/decorations";

// The edit surface offers two display modes, Live and Source, and hiding Markdown marks is a separate
// setting on Live. The editor still has four internal modes, and this module maps the stored preference to one.
export type EditMode = "live" | "source";
export const EDIT_MODES: readonly EditMode[] = ["live", "source"];

export const DISPLAYMODE_LS = "wks.editorDisplayMode";

/**
 * Normalizes any stored value (current, legacy "reading" / "wysiwyg", invalid or missing) to the two
 * modes. `hideMarks` is true only for legacy "wysiwyg".
 */
export function migrateStoredMode(raw: string | null | undefined): { mode: EditMode; hideMarks: boolean } {
  if (raw === "source") return { mode: "source", hideMarks: false };
  if (raw === "wysiwyg") return { mode: "live", hideMarks: true };
  return { mode: "live", hideMarks: false }; // "live", legacy "reading", invalid, unset
}

/** The next mode for the Ctrl+Alt+E cycle. */
export const nextEditMode = (m: EditMode): EditMode => (m === "live" ? "source" : "live");

/**
 * Reads this device's last mode and rewrites a legacy value. Reports a legacy "wysiwyg" so a member's
 * hide-marks setting can be carried over to the account.
 */
export function readLocalMode(): { mode: EditMode; migratedHideMarks: boolean } {
  let raw: string | null = null;
  try { raw = localStorage.getItem(DISPLAYMODE_LS); } catch { return { mode: "live", migratedHideMarks: false }; }
  const { mode, hideMarks } = migrateStoredMode(raw);
  if (raw !== null && raw !== mode) writeLocalMode(mode);
  return { mode, migratedHideMarks: hideMarks };
}

export function writeLocalMode(m: EditMode): void {
  try { localStorage.setItem(DISPLAYMODE_LS, m); } catch { /* no storage */ }
}

/**
 * The mode the editor is configured with. Hide-marks applies only to Live, and not while vim is on,
 * since vim works on the raw text.
 */
export function editorDisplayMode(mode: EditMode, hideMarks: boolean, vimOn: boolean): DisplayMode {
  return mode === "live" && hideMarks && !vimOn ? "wysiwyg" : mode;
}
