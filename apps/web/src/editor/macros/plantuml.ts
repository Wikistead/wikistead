import { asMacroSource, type FenceMacro } from "./registry";
import { showPlaceholder, showMacroLoading, macroFailed } from "./placeholder";
import { diagramVerdict } from "../live-preview/decorations";
import { plantumlHtmlRender } from "@wikistead/macro-render";
import { mountSourceEditor } from "./source-editor";

// ```plantuml: PlantUML is GPL and needs a JRE, so it is never bundled. It shows source unless an
// operator configures an external render service (Kroki or PlantUML) via the host's SSRF-guarded hook.
export const plantumlMacro: FenceMacro = {
  kind: "fence",
  lang: "plantuml",
  foldable: false,
  diagram: true, // shared diagram alignment
  exportFidelity: "degrade",
  summary: () => "PlantUML diagram",
  slash: { labelKey: "palette.plantuml", keywords: "diagram uml plantuml sequence class component", insert: "```plantuml\n\n```", caret: 12 },
  liveRender(body) {
    const el = document.createElement("div");
    el.className = "cm-lp-macro cm-lp-plantuml";
    el.setAttribute("data-testid", "macro-plantuml");
    // An empty <pre> would be invisible.
    if (!body.trim()) {
      el.classList.add("cm-lp-macro-empty");
      showPlaceholder(el, plantumlMacro, "empty-edit");
      return el;
    }
    const pre = document.createElement("pre");
    const code = document.createElement("code");
    code.textContent = body.trim(); // never innerHTML
    pre.appendChild(code);
    el.appendChild(pre);
    return el;
  },
  // Edit panel with preview for non-vim users. Saves on blur: each Y.Text write re-mounts the widget.
  editUI: {
    present: "inline",
    mount(container, source, ctx, save, editEnv) {
      const wrap = document.createElement("div");
      wrap.className = "cm-lp-plantuml-edit";
      const src = document.createElement("div");
      src.className = "cm-lp-plantuml-edit-src";
      const preview = document.createElement("div");
      preview.className = "cm-lp-plantuml cm-lp-plantuml-edit-preview";
      preview.setAttribute("data-testid", "plantuml-edit-preview");
      const showSource = (code: string) => {
        const pre = document.createElement("pre");
        const el = document.createElement("code");
        el.textContent = code.trim(); // never innerHTML
        pre.appendChild(el);
        preview.replaceChildren(pre);
      };
      // The host renders the preview. `seq` keeps only the latest, and object URLs are revoked on replace.
      let seq = 0;
      let objectUrl: string | null = null;
      const dropUrl = () => { if (objectUrl) { URL.revokeObjectURL(objectUrl); objectUrl = null; } };
      const renderPreview = (code: string) => {
        const host = editEnv?.renderDiagram;
        if (!host) { showSource(code); return; }
        const mine = ++seq;
        if (!preview.querySelector("img, pre, .wks-loading")) showMacroLoading(preview, plantumlMacro, `plantuml:${code.trim()}`);
        const settled = () => preview.removeAttribute("data-wks-placeholder");
        void host(asMacroSource(code)).then((res) => {
          if (mine !== seq) return; // superseded
          settled();
          // Invalid diagram and unreachable renderer get distinct messages. Unconfigured shows source.
          const v = diagramVerdict(res);
          if (!("blob" in v)) {
            showSource(code); // keep the source, never a broken embed
            if (v.reason === "unavailable") {
              const msg = macroFailed(plantumlMacro, () => renderPreview(code));
              msg.classList.add("cm-lp-macro-error-msg");
              msg.setAttribute("data-testid", "plantuml-edit-error");
              preview.prepend(msg);
            } else if (v.reason !== "degrade") {
              const msg = document.createElement("div");
              msg.className = "cm-lp-macro-error-msg";
              msg.setAttribute("data-testid", "plantuml-edit-error");
              showPlaceholder(msg, plantumlMacro, "invalid");
              preview.prepend(msg);
            }
            return;
          }
          dropUrl();
          objectUrl = URL.createObjectURL(v.blob);
          const img = document.createElement("img");
          img.className = "cm-lp-macro-rendered";
          img.alt = "plantuml diagram";
          img.setAttribute("data-testid", "plantuml-edit-rendered");
          img.src = objectUrl;
          preview.replaceChildren(img);
        }).catch(() => { if (mine === seq) {
            settled();
            showSource(code);
            preview.prepend(macroFailed(plantumlMacro, () => renderPreview(code)));
          } });
      };
      // Debounced (each render is a round-trip). The first one is immediate.
      let idle: ReturnType<typeof setTimeout> | undefined;
      const schedulePreview = (code: string) => {
        if (idle) clearTimeout(idle);
        idle = setTimeout(() => renderPreview(code), 500);
      };
      renderPreview(source);
      wrap.append(src, preview);
      container.appendChild(wrap);
      // Host source pane, or the local helper without one (unit tests).
      const editor = editEnv?.mountSurface?.({
        parent: src,
        doc: asMacroSource(source),
        kind: "code",
        testid: "plantuml-edit-src",
        onInput: (v) => schedulePreview(v), // preview only
        onCommit: (v) => save(v), // on blur
      }) ?? mountSourceEditor({
        parent: src,
        doc: source,
        dark: ctx.theme === "dark",
        vim: editEnv?.vim,
        testid: "plantuml-edit-src",
        onInput: (v) => schedulePreview(v),
        onCommit: (v) => save(asMacroSource(v)),
      });
      const focus = setTimeout(() => editor.focus(), 0);
      return {
        handlesEscape: () => editor.inVimInsert(), // first Escape leaves vim insert mode
        destroy() {
          clearTimeout(focus);
          if (idle) clearTimeout(idle);
          seq++; // drop in-flight render
          dropUrl();
          editor.destroy();
          wrap.remove();
        },
      };
    },
  },
  htmlRender: plantumlHtmlRender,
};
