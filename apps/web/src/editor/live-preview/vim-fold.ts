import { Vim } from "@replit/codemirror-vim";
import { foldCode, unfoldCode, toggleFold } from "@codemirror/language";

// Maps za/zo/zc, which @replit/codemirror-vim lacks, onto CodeMirror folding (see macros/fold.ts).
// Idempotent: the Vim singleton is global.
let registered = false;
export function registerVimFold(): void {
  if (registered) return;
  registered = true;
  Vim.defineAction("wksFoldToggle", (cm) => { toggleFold(cm.cm6); });
  Vim.defineAction("wksFoldOpen", (cm) => { unfoldCode(cm.cm6); });
  Vim.defineAction("wksFoldClose", (cm) => { foldCode(cm.cm6); });
  Vim.mapCommand("za", "action", "wksFoldToggle", {}, {});
  Vim.mapCommand("zo", "action", "wksFoldOpen", {}, {});
  Vim.mapCommand("zc", "action", "wksFoldClose", {}, {});
}
