import { Facet, type Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { Vim } from "@replit/codemirror-vim";

// Vim ex commands mapped to host actions.
export interface ExActions {
  exitEdit?: () => void; // :q: leave edit mode (back to the rendered view)
  publish?: () => void; // :wq: publish via the existing path (→ view on success)
  publishStay?: () => void; // :w: publish, stay in the edit surface
}

// Vim.defineEx is global, so handlers read callbacks from the issuing view's facet.
export const exActions = Facet.define<ExActions, ExActions>({
  combine: (vals) => vals[vals.length - 1] ?? {},
});

// The handler gets the CM5 adapter. `.cm6` is the EditorView.
interface VimAdapter { cm6?: EditorView }
const actionsOf = (cm: VimAdapter): ExActions => cm.cm6?.state.facet(exActions) ?? {};

let registered = false;
function registerOnce(): void {
  if (registered) return;
  registered = true;
  Vim.defineEx("quit", "q", (cm: VimAdapter) => actionsOf(cm).exitEdit?.());
  Vim.defineEx("write", "w", (cm: VimAdapter) => actionsOf(cm).publishStay?.());
  // codemirror-vim does not compose :wq from :w and :q.
  Vim.defineEx("wq", "wq", (cm: VimAdapter) => actionsOf(cm).publish?.());
}

// Registers the ex commands once and wires this view's callbacks.
export function vimExCommands(actions: ExActions): Extension {
  registerOnce();
  return exActions.of(actions);
}
