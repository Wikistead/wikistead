import { EditorView } from "@codemirror/view";
import type { FenceMacro, DirectiveMacro, MacroTheme, MacroSource } from "../macros/registry";
import { asMacroSource } from "../macros/registry";
import { macroFenceAt, directiveMacroAt } from "../macros/fence";
import { autoDemote } from "../macros/tier-cap";
import { ephemeralCollab, macroPresence, guestSurfaceFacet } from "./decorations";
import { CAPACITY_REASONS, capacityNoticeBodyKey } from "../liveness";
import i18n from "../../i18n";
import { macroPlaceholder, macroFailed, macroLoadingShape } from "../macros/placeholder";
import { loadingBlock } from "../../ui/loading-block";

// Edits a macro block in a modal. The macro's editor mounts outside CodeMirror, so the two cannot fight
// over focus. Save replaces the block's live range in one edit (last write wins).

// Modal shell. onMounted() registers cleanup (run even if the mount resolves after close);
// showNotice() is used when the collaboration room refuses the connection.
function modalFrame(
  view: EditorView,
  titleText: string,
  onSave: () => void,
): { content: HTMLElement; close: () => void; onMounted: (destroy: () => void) => void; showNotice: (text: string) => void } {
  const overlay = document.createElement("div");
  overlay.className = "wks-macro-modal";
  overlay.tabIndex = -1; // focusable so Escape reaches the overlay listener
  overlay.setAttribute("data-testid", "macro-modal");
  const panel = document.createElement("div");
  panel.className = "wks-macro-modal-panel";
  const bar = document.createElement("div");
  bar.className = "wks-macro-modal-bar";
  const title = document.createElement("span");
  title.className = "wks-macro-modal-title";
  title.textContent = titleText;
  const spacer = document.createElement("div");
  spacer.style.flex = "1";
  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "wks-macro-modal-btn";
  cancelBtn.textContent = "Cancel";
  cancelBtn.setAttribute("data-testid", "macro-modal-cancel");
  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "wks-macro-modal-btn wks-macro-modal-save";
  saveBtn.textContent = "Save";
  saveBtn.setAttribute("data-testid", "macro-modal-save");
  bar.append(title, spacer, cancelBtn, saveBtn);
  const notice = document.createElement("div");
  notice.className = "wks-macro-modal-notice";
  notice.setAttribute("data-testid", "macro-modal-notice");
  notice.hidden = true;
  const content = document.createElement("div");
  content.className = "wks-macro-modal-content";
  panel.append(bar, notice, content);
  overlay.append(panel);
  document.body.append(overlay);
  overlay.focus(); // so a bare Escape (no cell being typed) closes the modal

  let destroyFn: (() => void) | null = null;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    destroyFn?.();
    overlay.remove();
    view.focus();
  };
  cancelBtn.addEventListener("click", close);
  saveBtn.addEventListener("click", () => { onSave(); close(); });
  overlay.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } });
  const showNotice = (text: string) => {
    notice.textContent = text;
    notice.hidden = false;
  };
  return { content, close, onMounted: (d) => { if (closed) d(); else destroyFn = d; }, showNotice };
}

// Show a notice only for capacity refusals (CAPACITY_REASONS). Guests get wording without the
// member-only advice about revoking share links.
export function wireCapacityNotice(
  session: { onAuthFailed: (cb: (reason: string | undefined) => void) => void } | undefined,
  showNotice: (text: string) => void,
  isGuest: boolean,
): void {
  session?.onAuthFailed((reason) => {
    if (!CAPACITY_REASONS.has(reason ?? "")) return;
    showNotice(i18n.t(capacityNoticeBodyKey(isGuest)));
  });
}

// Fenced-code (```lang) and container-directive (:::name) macros with a modal editor.
export function openMacroModal(
  view: EditorView,
  macro: FenceMacro | DirectiveMacro,
  getPos: () => number, // live position of the block
  theme: MacroTheme,
): void {
  if (macro.richEditUI?.present !== "modal") return;
  const resolve = () => {
    if (macro.kind === "directive") {
      const d = directiveMacroAt(view.state, getPos());
      return d && { from: d.from, to: d.to, body: d.body, wrap: (b: string) => `:::${d.name}\n${b}\n:::` };
    }
    const f = macroFenceAt(view.state, getPos());
    return f && { from: f.from, to: f.to, body: f.body, wrap: (b: string) => "```" + f.lang + "\n" + b + "\n```" };
  };
  const start = resolve();
  if (!start) return;
  const originalBody = start.body;
  let getBody: () => MacroSource = () => asMacroSource(originalBody);
  const frame = modalFrame(view, "summary" in macro ? macro.summary(originalBody) : macro.name, () => {
    const cur = resolve();
    if (!cur) return;
    if (cur.body !== originalBody) console.warn("macro block was edited concurrently; applying last write");
    // Write at the lowest syntax level that can represent the content. Macros without a tier as-is.
    let source = asMacroSource(cur.wrap(getBody()));
    if (macro.tier) source = autoDemote(macro.tier, source);
    view.dispatch({ changes: { from: cur.from, to: cur.to, insert: source } });
  });
  // Collab-capable macros (Excalidraw) get a temporary room keyed by the block's start offset. The
  // session is a host channel, and the macro API stays {theme}.
  const collabFactory = macro.richEditUI.collab ? view.state.facet(ephemeralCollab) : null;
  const session = collabFactory ? collabFactory(String(start.from)) : undefined;
  // Otherwise a capacity refusal leaves the modal silently inactive.
  wireCapacityNotice(session, frame.showNotice, view.state.facet(guestSurfaceFacet));
  // Awareness badge for co-editors, cleared on close.
  const presence = view.state.facet(macroPresence);
  presence?.set(String(start.from));
  // The editor's code downloads on first use.
  const editor = macro.richEditUI.editor;
  const mountEditor = () => {
    const pending = loadingBlock({ shape: macroLoadingShape(macro), label: macroPlaceholder(macro, "loading") });
    frame.content.appendChild(pending);
    void editor.mount(frame.content, asMacroSource(originalBody), { theme }, session).then((c) => {
      pending.remove();
      getBody = () => c.getBody();
      frame.onMounted(() => { presence?.set(null); c.destroy(); session?.destroy(); });
    }, (err) => {
      pending.remove();
      frame.content.appendChild(macroFailed(macro, mountEditor, err));
      // Closing from the failed state still releases the room.
      frame.onMounted(() => { presence?.set(null); session?.destroy(); });
    });
  };
  mountEditor();
}

// Tables edit inline (table.ts). The modal is for non-text macros.
