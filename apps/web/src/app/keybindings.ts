// Remappable keyboard shortcuts: the chord commands, plus helpers to turn a KeyboardEvent into a chord
// string (using event.code, so JIS and AltGr layouts work) and resolve a command's key from the user's
// overrides. Structural keys and vim's keymap are not here.

export interface CommandDef {
  id: string;
  labelKey: string; // i18n key for the human label
  defaultKey: string; // CodeMirror/Mod-style chord string
}

// Window-level chord commands shown in the rebinding UI. `palette.next/prev` are accepted by the server
// but not wired yet, so only their defaults (Ctrl-j/k) apply.
export const COMMANDS: CommandDef[] = [
  { id: "editor.toggleVim", labelKey: "account.cmd_toggleVim", defaultKey: "Ctrl-Alt-v" },
  // Cycle the editor display mode. Ctrl+Alt+E, since Ctrl-E is vim's scroll-down. Edit mode only.
  { id: "editor.cycleDisplayMode", labelKey: "account.cmd_cycleDisplayMode", defaultKey: "Ctrl-Alt-e" },
  { id: "search.focus", labelKey: "account.cmd_searchFocus", defaultKey: "Mod-k" },
];
const DEFAULTS: Record<string, string> = { "palette.next": "Ctrl-j", "palette.prev": "Ctrl-k" };

// Keys the browser owns, which a page cannot intercept. Matches the server's RESERVED_KEYS.
export const RESERVED_KEYS = ["Mod-w", "Mod-n", "Mod-t", "Ctrl-w", "Ctrl-n", "Ctrl-t"];

export type Keybindings = Record<string, string>;

export function resolveKey(id: string, overrides: Keybindings | undefined): string {
  const def = COMMANDS.find((c) => c.id === id)?.defaultKey ?? DEFAULTS[id] ?? "";
  return overrides?.[id] ?? def;
}

// The base (non-modifier) key from event.code, lowercased/ascii so the chord is stable
// across layouts (KeyV→"v", Digit1→"1", Comma→","). null for a pure modifier press.
function codeToBase(code: string): string | null {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^F\d{1,2}$/.test(code)) return code; // F1..F12
  const sym: Record<string, string> = {
    Comma: ",", Period: ".", Slash: "/", Backslash: "\\", Semicolon: ";",
    Quote: "'", BracketLeft: "[", BracketRight: "]", Minus: "-", Equal: "=", Backquote: "`",
    Enter: "Enter", Space: "Space",
  };
  return sym[code] ?? null;
}

// A normalized chord from a KeyboardEvent (fixed modifier order). null if only modifiers
// are held (so the capture UI ignores them until a real key arrives).
export function chordFromEvent(e: KeyboardEvent): string | null {
  const base = codeToBase(e.code);
  if (!base) return null;
  const parts: string[] = [];
  if (e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  if (e.metaKey) parts.push("Meta");
  parts.push(base);
  return parts.join("-");
}

// Does an event match a chord string? "Mod-" accepts Ctrl or Meta. (CodeMirror parses chords itself.)
export function eventMatches(e: KeyboardEvent, chord: string): boolean {
  const fromEvent = chordFromEvent(e);
  if (!fromEvent) return false;
  if (fromEvent === chord) return true;
  // Normalize a "Mod-" chord to whichever primary modifier this event used.
  if (chord.startsWith("Mod-")) {
    const rest = chord.slice(4);
    return fromEvent === `Ctrl-${rest}` || fromEvent === `Meta-${rest}`;
  }
  return false;
}

// Human-readable display for a chord (⌘/⌥ on mac-ish, else Ctrl/Alt). Display only.
export function displayChord(chord: string): string {
  return chord
    .replace(/\bMod\b/, "Ctrl/⌘")
    .split("-")
    .map((p) => (p.length === 1 ? p.toUpperCase() : p))
    .join("+");
}

// Client-side validation matching the server (non-empty, not reserved, not another command's key).
// Returns an error key or null.
export function validateAssignment(id: string, chord: string, current: Keybindings): string | null {
  if (!chord) return "account.kbEmpty";
  if (RESERVED_KEYS.includes(chord)) return "account.kbReserved";
  for (const c of COMMANDS) {
    if (c.id === id) continue;
    if (resolveKey(c.id, current) === chord) return "account.kbDuplicate";
  }
  return null;
}
