import { Vim, getCM } from "@replit/codemirror-vim";
import type { Extension } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";
import { linkifyPaste } from "./paste-linkify";

// Vim `p`/`P` read the system clipboard when the account setting is 'paste'.
//
// A capture-phase keydown, since vim consumes keys before any keymap. The clipboard text (linkified
// like Ctrl+V) goes into the unnamed register and the key is replayed, so placement and dot-repeat
// stay vim's. A trailing newline makes it linewise. Counts, registers, other modes and 'off' fall
// through, and nested editors keep their own instance. Yank and delete never write the OS clipboard.
// The mode is module-level so toggling it never reconfigures the vim compartment.

export type VimClipboardMode = "off" | "paste";

let vimClipboardMode: VimClipboardMode = "off";

export function setVimClipboardMode(mode: VimClipboardMode): void {
  vimClipboardMode = mode;
}

// Linkified in the body, raw in a nested island.
export function clipboardPastePayload(text: string, nested: boolean): string {
  if (nested) return text;
  return linkifyPaste({ text, html: "", selectedText: "" }) ?? text;
}

export function vimClipboardPaste(nested: boolean): Extension {
  return ViewPlugin.define((view) => {
    const onKeydown = (e: KeyboardEvent) => {
      if (e.key !== "p" && e.key !== "P") return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (vimClipboardMode !== "paste") return;
      // Nested editors and table cells handle their own keys.
      const src = e.target as HTMLElement | null;
      if (src && src !== view.contentDOM) return;
      if (view.state.readOnly) return;
      const cm = getCM(view);
      const vim = cm?.state.vim;
      if (!vim || vim.insertMode || vim.visualMode) return;
      const is = vim.inputState;
      // A count sits in inputState.keyBuffer until the command key arrives, before it reaches prefixRepeat
      // (@replit/codemirror-vim 6.3).
      if (is && (is.operator || is.registerName || (is.prefixRepeat && is.prefixRepeat.length) || (is.keyBuffer && is.keyBuffer.length))) return;
      const clip = typeof navigator === "undefined" ? undefined : navigator.clipboard;
      if (!clip?.readText) return; // no async clipboard API (insecure context)
      const key = e.key;
      e.preventDefault();
      e.stopImmediatePropagation();
      const replay = () => { try { Vim.handleKey(cm!, key, "mapping"); } catch { /* view destroyed during the read */ } };
      clip.readText().then(
        (text) => {
          if (!text) { replay(); return; } // empty clipboard: paste the vim register
          const payload = clipboardPastePayload(text, nested);
          try { Vim.getRegisterController().getRegister().setText(payload, payload.endsWith("\n")); } catch { /* register unavailable */ }
          replay();
        },
        () => { replay(); }, // permission denied: paste the vim register
      );
    };
    view.contentDOM.addEventListener("keydown", onKeydown, true); // capture: before vim's handler
    return { destroy() { view.contentDOM.removeEventListener("keydown", onKeydown, true); } };
  });
}
