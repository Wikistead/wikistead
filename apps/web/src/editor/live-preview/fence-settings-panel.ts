import { EditorView, showTooltip, keymap, type Tooltip } from "@codemirror/view";
import { StateField, StateEffect, Prec, type EditorState, type Extension } from "@codemirror/state";
import { renderMacroSettings } from "./macro-settings-controls";
import { codeFenceSettings, fenceInfoOf, withFenceInfo } from "../macros/fence-settings";
import { codeFenceOpeningAt } from "./context-menu";
import i18n from "../../i18n";
import { ICON_CLOSE } from "../macros/md-render";

// Settings panel for a code fence, in CM's tooltip layer (CM removes UI parented to a widget). The
// controls come from the macro's declaration (fence-settings.ts).

export const openFenceSettings = StateEffect.define<number>(); // the opening fence line's offset
export const closeFenceSettings = StateEffect.define<null>();

function fenceLineAt(state: EditorState, pos: number): { from: number; to: number; text: string } | null {
  const line = state.doc.lineAt(Math.min(Math.max(pos, 0), state.doc.length));
  return /^(\s*)([`~]{3,})/.test(line.text) ? { from: line.from, to: line.to, text: line.text } : null;
}

function settingsTooltip(pos: number): Tooltip {
  return {
    pos,
    above: false,
    arrow: true,
    // CM's default tooltip frame is removed in CSS via `.cm-tooltip:has(.cm-lp-fence-settings)`.
    create(view) {
      const dom = document.createElement("div");
      dom.className = "cm-lp-fence-settings";
      dom.setAttribute("data-testid", "fence-settings-panel");
      // Keep clicks from reaching the editor, which would move the selection and close the panel.
      dom.addEventListener("mousedown", (e) => e.stopPropagation());
      // Text inputs commit on `change`, but an outside click removes the panel before blur. So ✕ and outside
      // clicks commit the focused input first; Escape discards it.
      const flushPendingText = () => {
        const active = document.activeElement;
        if (active instanceof HTMLInputElement && active.type === "text" && dom.contains(active)) {
          active.dispatchEvent(new Event("change"));
        }
      };
      const dismiss = (flush: boolean) => {
        if (flush) flushPendingText();
        view.dispatch({ effects: closeFenceSettings.of(null) });
        view.focus();
      };
      // Attached a tick later so the opening mousedown does not close it. A native <select> dropdown fires
      // no document mousedown.
      const onDocMouseDown = (e: MouseEvent) => {
        const t = e.target as Node | null;
        if (t && dom.contains(t)) return;
        dismiss(true);
      };
      const attach = setTimeout(() => document.addEventListener("mousedown", onDocMouseDown, true), 0);
      dom.addEventListener("keydown", (e) => {
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); dismiss(false); }
      });

      const header = document.createElement("div");
      header.className = "cm-lp-fence-settings-head";
      const title = document.createElement("span");
      title.className = "cm-lp-fence-settings-title";
      title.textContent = i18n.t("contextMenu.codeSettings");
      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "cm-lp-fence-settings-close";
      closeBtn.setAttribute("data-testid", "fence-settings-close");
      closeBtn.setAttribute("aria-label", i18n.t("common.close"));
      closeBtn.innerHTML = ICON_CLOSE; // trusted constant SVG
      closeBtn.addEventListener("click", (e) => { e.preventDefault(); dismiss(true); });
      header.append(title, closeBtn);
      dom.append(header);

      const line = fenceLineAt(view.state, pos);
      const panel = renderMacroSettings(codeFenceSettings, fenceInfoOf(line?.text ?? ""), (next) => {
        const now = fenceLineAt(view.state, pos); // re-read: the doc may have changed since mount
        if (!now) return;
        const rewritten = withFenceInfo(now.text, next);
        if (rewritten === now.text) return;
        // Only the opening line is replaced.
        view.dispatch({ changes: { from: now.from, to: now.to, insert: rewritten }, userEvent: "input" });
      });
      dom.append(panel.dom);
      // Focus the first control for keyboard use.
      queueMicrotask(() => (dom.querySelector("select, input, button:not(.cm-lp-fence-settings-close)") as HTMLElement | null)?.focus());
      return {
        dom,
        destroy: () => {
          clearTimeout(attach);
          document.removeEventListener("mousedown", onDocMouseDown, true);
          panel.destroy();
        },
      };
    },
  };
}

// Also closes when its fence is gone.
export const fenceSettingsField = StateField.define<number | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(openFenceSettings)) return e.value;
      if (e.is(closeFenceSettings)) return null;
    }
    if (value == null) return null;
    const moved = tr.changes.mapPos(value, -1);
    return fenceLineAt(tr.state, moved) ? moved : null;
  },
  provide: (f) =>
    showTooltip.compute([f], (state) => {
      const at = state.field(f);
      return at == null ? null : settingsTooltip(at);
    }),
});

export function toggleFenceSettings(view: EditorView, pos: number): boolean {
  if (!fenceLineAt(view.state, pos)) return false;
  const open = view.state.field(fenceSettingsField, false);
  view.dispatch({ effects: open == null ? openFenceSettings.of(pos) : closeFenceSettings.of(null) });
  return true;
}

// Opens the panel for the fence at the caret; false outside a fence so the key falls through.
function openFenceSettingsAtCaret(view: EditorView): boolean {
  const at = codeFenceOpeningAt(view.state, view.state.selection.main.head);
  if (at == null) return false;
  if (view.state.field(fenceSettingsField, false) != null) return false; // already open
  view.dispatch({ effects: openFenceSettings.of(at) });
  return true;
}

// The ✎ button is part of FenceHeaderWidget in decorations.ts.
export function codeFenceSettingsPanel(): Extension {
  return [
    fenceSettingsField,
    Prec.high(keymap.of([{ key: "Mod-Alt-Enter", run: openFenceSettingsAtCaret }])),
  ];
}
