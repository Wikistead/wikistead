import { EditorView, showTooltip, keymap, type Tooltip, type TooltipView } from "@codemirror/view";
import { StateField, StateEffect, EditorSelection, Prec } from "@codemirror/state";
import i18n from "../../i18n";
import { vimKeyboardVisual } from "./palette";
import { INLINE_FORMATS } from "./commands";
import { formatButtonContent } from "./format-preview";
import { streamAiTransform } from "./ai-transform-client";
import { ICON_CHEVRON_RIGHT, ICON_CHEVRON_LEFT, ICON_SPARKLES } from "../macros/md-render";
import type { Bearer } from "../../data/apiClient";
import { notify } from "../../ui/toast";

// Selection bubble buttons, from the same INLINE_FORMATS as the `\` palette. Blocks and inserts live
// in the `/` palette.
function mkButton(content: string | HTMLElement, title: string, run: () => void): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "lp-toolbar-btn";
  if (typeof content === "string") button.textContent = content;
  else button.appendChild(content);
  button.dataset.tip = title;
  // preventDefault on mousedown keeps the editor's selection and focus.
  button.addEventListener("mousedown", (e) => { e.preventDefault(); run(); });
  return button;
}

// Runs on "click" so Enter/Space work. `detail === 0` means keyboard. mousedown is still prevented to
// keep the selection.
function mkTriggerButton(content: string | HTMLElement, title: string, expanded: boolean, run: (e: MouseEvent) => void): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "lp-toolbar-btn";
  if (typeof content === "string") button.textContent = content;
  else button.appendChild(content);
  button.dataset.tip = title;
  button.dataset.testid = "ai-menu-trigger";
  button.setAttribute("aria-haspopup", "menu");
  button.setAttribute("aria-expanded", String(expanded));
  button.addEventListener("mousedown", (e) => e.preventDefault());
  button.addEventListener("click", run);
  return button;
}

// Copied by hand from TRANSFORM_ACTIONS in the server's routes/ai-transform.ts. Keep them in step.
const AI_ACTIONS: { action: string; labelKey: string }[] = [
  { action: "improve", labelKey: "editorAi.improve" },
  { action: "fix", labelKey: "editorAi.fix" },
  { action: "shorten", labelKey: "editorAi.shorten" },
  { action: "lengthen", labelKey: "editorAi.lengthen" },
  { action: "continue", labelKey: "editorAi.continue" },
  { action: "summarize", labelKey: "editorAi.summarize" },
  { action: "explain", labelKey: "editorAi.explain" },
];
// Common actions first. Derived from AI_ACTIONS so the parity test reads one array.
const AI_PRIMARY_NAMES = new Set(["improve", "fix", "shorten", "lengthen"]);
const AI_PRIMARY_ACTIONS = AI_ACTIONS.filter((a) => AI_PRIMARY_NAMES.has(a.action));
const AI_MORE_ACTIONS = AI_ACTIONS.filter((a) => !AI_PRIMARY_NAMES.has(a.action));
// Presets replace a text field because vim's keymap can swallow keystrokes of an input in view.dom.
// `value` is the English `param` the server expects.
const AI_TONES = [
  { value: "Formal", labelKey: "editorAi.tones.formal" },
  { value: "Casual", labelKey: "editorAi.tones.casual" },
  { value: "Confident", labelKey: "editorAi.tones.confident" },
  { value: "Friendly", labelKey: "editorAi.tones.friendly" },
  { value: "Persuasive", labelKey: "editorAi.tones.persuasive" },
];
const AI_LANGUAGES = [
  { value: "English", labelKey: "editorAi.languages.english" },
  { value: "Spanish", labelKey: "editorAi.languages.spanish" },
  { value: "French", labelKey: "editorAi.languages.french" },
  { value: "German", labelKey: "editorAi.languages.german" },
  { value: "Japanese", labelKey: "editorAi.languages.japanese" },
  { value: "Chinese", labelKey: "editorAi.languages.chinese" },
  { value: "Portuguese", labelKey: "editorAi.languages.portuguese" },
  { value: "Korean", labelKey: "editorAi.languages.korean" },
  { value: "Russian", labelKey: "editorAi.languages.russian" },
  { value: "Arabic", labelKey: "editorAi.languages.arabic" },
];

// Streams one transform, replacing [from, to) with the growing result, one transaction per delta. The
// growing selection doubles as the progress indicator.
async function runAiTransform(view: EditorView, from: number, to: number, action: string, text: string, param: string | undefined, bearer: Bearer): Promise<void> {
  let end = to;
  let accumulated = "";
  for await (const ev of streamAiTransform(action, text, param, bearer)) {
    if (!view.dom.isConnected) return; // editor unmounted mid-stream
    if ("delta" in ev) {
      accumulated += ev.delta;
      view.dispatch({
        changes: { from, to: end, insert: accumulated },
        selection: EditorSelection.range(from, from + accumulated.length),
        scrollIntoView: true,
      });
      end = from + accumulated.length;
    } else if ("error" in ev) {
      // Partial output stays (undoable), matching the server.
      notify.error(i18n.t("editorAi.failed"));
    }
  }
}

type AiMenuPage = "main" | "tone" | "lang";
interface AiMenuState { selFrom: number; selTo: number; page: AiMenuPage; index: number; openedByKeyboard: boolean }
// `icon` is the submenu chevron. `run` gets whether activation came from the keyboard, which decides
// the next page's initial highlight.
interface AiMenuItem { label: string; testId?: string; icon?: "forward" | "back"; run: (view: EditorView, openedByKeyboard: boolean) => void }

// Floating toolbar over a non-empty selection, as a CM tooltip (CM removes foreign nodes in view.dom).
// The AI menu is a second tooltip on the same selection: as a flex child it would stretch the buttons,
// and absolute positioning would lose CM's edge flipping.
export function floatingToolbar(ai?: { bearer: Bearer }) {
  // AI menu state (only used when `ai` is provided).
  const openAiMenu = StateEffect.define<{ selFrom: number; selTo: number; openedByKeyboard: boolean }>();
  const closeAiMenu = StateEffect.define<null>();
  const moveAiMenuIndex = StateEffect.define<number>();
  const gotoAiMenuPage = StateEffect.define<{ page: AiMenuPage; openedByKeyboard: boolean }>();

  function aiMenuItemCount(page: AiMenuPage): number {
    if (page === "main") return AI_PRIMARY_ACTIONS.length + AI_MORE_ACTIONS.length + 2; // + tone/translate openers
    return 1 + (page === "tone" ? AI_TONES.length : AI_LANGUAGES.length); // "back" row + presets
  }

  // Rendering and Enter read the same list, so Enter runs the highlighted row.
  function aiMenuItems(v: AiMenuState): AiMenuItem[] {
    const bearer = ai!.bearer;
    const startTransform = (view: EditorView, action: string, param?: string) => {
      const sel = view.state.selection.main; // re-read: the selection may have moved since open
      const selectedText = view.state.sliceDoc(sel.from, sel.to);
      view.dispatch({ effects: closeAiMenu.of(null) });
      void runAiTransform(view, sel.from, sel.to, action, selectedText, param, bearer);
    };
    if (v.page === "main") {
      return [
        ...AI_PRIMARY_ACTIONS.map((a): AiMenuItem => ({ label: i18n.t(a.labelKey), testId: `ai-action-${a.action}`, run: (view) => startTransform(view, a.action) })),
        ...AI_MORE_ACTIONS.map((a): AiMenuItem => ({ label: i18n.t(a.labelKey), testId: `ai-action-${a.action}`, run: (view) => startTransform(view, a.action) })),
        { label: i18n.t("editorAi.tone"), testId: "ai-action-tone", icon: "forward", run: (view, openedByKeyboard) => view.dispatch({ effects: gotoAiMenuPage.of({ page: "tone", openedByKeyboard }) }) },
        { label: i18n.t("editorAi.translate"), testId: "ai-action-translate", icon: "forward", run: (view, openedByKeyboard) => view.dispatch({ effects: gotoAiMenuPage.of({ page: "lang", openedByKeyboard }) }) },
      ];
    }
    // Submenus replace the list so rows do not shift under the pointer.
    const list = v.page === "tone" ? AI_TONES : AI_LANGUAGES;
    const action = v.page === "tone" ? "tone" : "translate";
    return [
      { label: i18n.t(v.page === "tone" ? "editorAi.tone" : "editorAi.translate"), testId: "ai-submenu-back", icon: "back", run: (view, openedByKeyboard) => view.dispatch({ effects: gotoAiMenuPage.of({ page: "main", openedByKeyboard }) }) },
      ...list.map((preset): AiMenuItem => ({ label: i18n.t(preset.labelKey), run: (view) => startTransform(view, action, preset.value) })),
    ];
  }

  const aiMenuField = StateField.define<AiMenuState | null>({
    create: () => null,
    update(value, tr) {
      for (const e of tr.effects) {
        // Opened by mouse: nothing highlighted (-1). By keyboard: the first row.
        if (e.is(openAiMenu)) return { selFrom: e.value.selFrom, selTo: e.value.selTo, page: "main" as const, index: e.value.openedByKeyboard ? 0 : -1, openedByKeyboard: e.value.openedByKeyboard };
        if (e.is(closeAiMenu)) return null;
        // Same highlight rule as opening.
        if (e.is(gotoAiMenuPage) && value) return { ...value, page: e.value.page, index: e.value.openedByKeyboard ? 0 : -1, openedByKeyboard: e.value.openedByKeyboard };
        if (e.is(moveAiMenuIndex) && value) {
          const count = aiMenuItemCount(value.page);
          const index = ((value.index + e.value) % count + count) % count;
          return { ...value, index };
        }
      }
      // The menu acts on the selection it opened for.
      if (value && (tr.docChanged || tr.selection)) return null;
      return value;
    },
    provide: (f) => showTooltip.computeN([f], (state) => {
      const v = state.field(f);
      return v ? [aiMenuTooltip(v)] : [];
    }),
  });

  function isAiMenuOpen(view: EditorView): boolean {
    return view.state.field(aiMenuField, false) != null;
  }

  // Escape restores that selection.
  function closeAiMenuAndRestore(view: EditorView): boolean {
    const v = view.state.field(aiMenuField, false);
    if (!v) return false;
    view.dispatch({ effects: closeAiMenu.of(null), selection: EditorSelection.range(v.selFrom, v.selTo) });
    view.focus();
    return true;
  }

  const aiMenuKeymap = Prec.highest(keymap.of([
    { key: "ArrowDown", run: (view) => { if (!isAiMenuOpen(view)) return false; view.dispatch({ effects: moveAiMenuIndex.of(+1) }); return true; } },
    { key: "ArrowUp", run: (view) => { if (!isAiMenuOpen(view)) return false; view.dispatch({ effects: moveAiMenuIndex.of(-1) }); return true; } },
    {
      key: "Enter", run: (view) => {
        const v = view.state.field(aiMenuField, false);
        if (!v) return false;
        aiMenuItems(v)[v.index]?.run(view, true);
        return true;
      },
    },
    // No Tab binding.
    { key: "Escape", run: closeAiMenuAndRestore },
  ]));

  // Focus stays in the editor. aiMenuKeymap drives `v.index`.
  function aiMenuTooltip(v: AiMenuState): Tooltip {
    return {
      pos: v.selFrom,
      end: v.selTo,
      above: true,
      strictSide: false,
      arrow: false,
      create: (view): TooltipView => {
        const dom = document.createElement("div");
        dom.className = "lp-ai-menu";
        dom.setAttribute("role", "menu");
        dom.setAttribute("data-testid", "ai-menu");

        const items = aiMenuItems(v);
        const sep = () => { const s = document.createElement("div"); s.className = "lp-ai-menu-sep"; dom.appendChild(s); };
        items.forEach((item, i) => {
          const isBack = v.page !== "main" && i === 0;
          const b = document.createElement("button");
          b.type = "button";
          b.setAttribute("role", "menuitem");
          b.className = (isBack ? "lp-ai-menu-back" : "lp-ai-menu-item") + (i === v.index ? " is-selected" : "");
          if (item.icon === "back") {
            const ic = document.createElement("span");
            ic.className = "lp-ai-menu-icon";
            ic.innerHTML = ICON_CHEVRON_LEFT;
            b.appendChild(ic);
          }
          const text = document.createElement("span");
          text.textContent = item.label;
          b.appendChild(text);
          if (item.icon === "forward") {
            const ic = document.createElement("span");
            ic.className = "lp-ai-menu-icon lp-ai-menu-icon-trailing";
            ic.innerHTML = ICON_CHEVRON_RIGHT;
            b.appendChild(ic);
          }
          if (i === v.index) b.setAttribute("data-selected", "true");
          if (item.testId) b.dataset.testid = item.testId;
          // Pointer only. The keyboard goes through aiMenuKeymap.
          b.addEventListener("mousedown", (e) => { e.preventDefault(); item.run(view, false); });
          dom.appendChild(b);
          // Visual grouping on the main page: primary actions / more actions / tone+translate.
          if (v.page === "main" && (i === AI_PRIMARY_ACTIONS.length - 1 || i === AI_PRIMARY_ACTIONS.length + AI_MORE_ACTIONS.length - 1)) sep();
          if (isBack) sep();
        });

        // Deferred a tick so the opening click does not close it.
        const onDocMouseDown = (ev: MouseEvent) => {
          if (!dom.contains(ev.target as Node)) view.dispatch({ effects: closeAiMenu.of(null) });
        };
        const t = window.setTimeout(() => document.addEventListener("mousedown", onDocMouseDown), 0);
        return { dom, destroy() { window.clearTimeout(t); document.removeEventListener("mousedown", onDocMouseDown); } };
      },
    };
  }

  function bubble(from: number, to: number): Tooltip {
    return {
      pos: from,
      end: to,
      above: true,
      strictSide: false,
      arrow: false,
      create: (view) => {
        const dom = document.createElement("div");
        dom.className = "lp-toolbar";
        dom.setAttribute("data-testid", "format-bubble");
        for (const fmt of INLINE_FORMATS) dom.appendChild(mkButton(formatButtonContent(fmt), i18n.t(fmt.labelKey), () => fmt.run(view)));

        if (ai) {
          const triggerContent = document.createElement("span");
          triggerContent.className = "lp-ai-trigger-content";
          triggerContent.innerHTML = ICON_SPARKLES; // trusted constant SVG
          const triggerLabel = document.createElement("span");
          triggerLabel.textContent = i18n.t("editorAi.trigger");
          triggerContent.appendChild(triggerLabel);
          dom.appendChild(mkTriggerButton(triggerContent, i18n.t("editorAi.trigger"), isAiMenuOpen(view), (e) => {
            if (isAiMenuOpen(view)) { view.dispatch({ effects: closeAiMenu.of(null) }); }
            else {
              const sel = view.state.selection.main;
              view.dispatch({ effects: openAiMenu.of({ selFrom: sel.from, selTo: sel.to, openedByKeyboard: e.detail === 0 }) });
            }
            view.focus();
          }));
        }

        return { dom };
      },
    };
  }

  const bubbleField = StateField.define<readonly Tooltip[]>({
    create: () => [],
    update(value, tr) {
      if (!tr.docChanged && !tr.selection && !tr.effects.length) return value;
      const sel = tr.state.selection.main;
      // A keyboard-made vim selection shows the "\" hint instead (same vimKeyboardVisual check).
      if (sel.empty || vimKeyboardVisual(tr.state)) return [];
      return [bubble(sel.from, sel.to)];
    },
    provide: (f) => showTooltip.computeN([f], (state) => state.field(f)),
  });

  return ai ? [bubbleField, aiMenuField, aiMenuKeymap] : [bubbleField];
}
