import { asMacroSource, type DirectiveMacro, type EditUI } from "./registry";
import { parseDirectiveOpen } from "./directive-parser";
// Type list and export renderer are in @wikistead/macro-render, shared with the server.
import { CALLOUT_TYPES, calloutHtmlRender, type CalloutType } from "@wikistead/macro-render";
import i18n from "../../i18n";
import { calloutTypeOption } from "./callout-type-ui";

// Edit panel. Scope "block" so it can change the directive name and `[label]`.
const calloutEditUI: EditUI = {
  present: "inline",
  sourceScope: "block",
  mount(container, source, _ctx, save, editEnv) {
    const lines = source.split("\n");
    const open = parseDirectiveOpen(lines[0] ?? "");
    let type = open?.name ?? "note";
    let label = open?.label ?? "";
    let body = lines.slice(1, Math.max(1, lines.length - 1)).join("\n");
    const commit = () => save(asMacroSource(`:::${type}${label ? `[${label}]` : ""}\n${body}\n:::`));

    const wrap = document.createElement("div");
    wrap.className = "cm-lp-callout-edit";
    const title = document.createElement("div");
    title.className = "cm-lp-callout-edit-title";
    title.textContent = i18n.t("calloutEdit.title");
    const field = (labelText: string): HTMLLabelElement => {
      const f = document.createElement("label");
      f.className = "cm-lp-callout-edit-field";
      const cap = document.createElement("span");
      cap.className = "cm-lp-callout-edit-cap";
      cap.textContent = labelText;
      f.appendChild(cap);
      return f;
    };
    // Type chips. aria-pressed marks the current one.
    const typeField = field(i18n.t("calloutEdit.type"));
    const typeGroup = document.createElement("div");
    typeGroup.className = "cm-lp-callout-edit-types";
    typeGroup.setAttribute("role", "group");
    typeGroup.setAttribute("aria-label", i18n.t("calloutEdit.type"));
    typeGroup.setAttribute("data-testid", "callout-edit-type");
    const renderTypes = () => {
      typeGroup.textContent = "";
      for (const ty of CALLOUT_TYPES) {
        const b = calloutTypeOption(ty, ty === type);
        b.setAttribute("data-testid", `callout-edit-type-${ty}`);
        const activate = () => {
          if (type === ty) return;
          type = ty;
          commit();
          renderTypes(); // move the pressed state
        };
        // preventDefault keeps the panel's focus and selection.
        b.addEventListener("mousedown", (e) => {
          e.preventDefault();
          e.stopPropagation();
          activate();
        });
        // Keyboard activation. After a mouse click it is a no-op. stopPropagation is needed because renderTypes() rebuilds
        // the row while the click is bubbling.
        b.addEventListener("click", (e) => {
          e.stopPropagation();
          activate();
        });
        typeGroup.appendChild(b);
      }
    };
    renderTypes();
    typeField.appendChild(typeGroup);

    const labelField = field(i18n.t("calloutEdit.header"));
    const labelIn = document.createElement("input");
    labelIn.className = "cm-lp-callout-edit-label";
    labelIn.value = label;
    labelIn.placeholder = i18n.t("calloutEdit.headerPlaceholder");
    labelIn.setAttribute("aria-label", i18n.t("calloutEdit.header"));
    labelIn.setAttribute("data-testid", "callout-edit-label");
    labelIn.addEventListener("change", () => { label = labelIn.value.trim(); commit(); });
    labelField.appendChild(labelIn);
    const bodyField = field(i18n.t("calloutEdit.content"));
    // The body is Markdown: use the host surface, else a textarea (unit tests).
    const surface = editEnv?.mountSurface?.({
      parent: bodyField,
      doc: asMacroSource(body),
      kind: "markdown",
      testid: "callout-edit-body",
      onCommit: (v) => { body = v; commit(); },
    });
    let bodyTa: HTMLTextAreaElement | null = null;
    if (!surface) {
      bodyTa = document.createElement("textarea");
      bodyTa.className = "cm-lp-callout-edit-body";
      bodyTa.value = body;
      bodyTa.spellcheck = false;
      bodyTa.placeholder = i18n.t("calloutEdit.contentPlaceholder");
      bodyTa.setAttribute("aria-label", i18n.t("calloutEdit.content"));
      bodyTa.setAttribute("data-testid", "callout-edit-body");
      bodyTa.addEventListener("change", () => { body = bodyTa!.value; commit(); });
      bodyField.appendChild(bodyTa);
    }
    wrap.append(title, typeField, labelField, bodyField);
    container.appendChild(wrap);
    const f = setTimeout(() => (surface ? surface.focus() : bodyTa?.focus()), 0);
    return {
      destroy() { clearTimeout(f); surface?.destroy(); wrap.remove(); },
      handlesEscape: () => surface?.inVimInsert() ?? false, // vim insert Escape stays in the panel
    };
  },
};

// Typed callouts (Obsidian/GitHub style): each type is a directive name (`:::note`, `:::tip`, …,
// case-insensitive) with an optional `[label]`. Unknown types render as `note`.

interface CalloutSpec {
  type: CalloutType;
  icon: string; // Lucide name, drawn as mask-image SVG
}

// Keys the mask-image CSS in decorations.ts.
const ICONS: Record<CalloutType, string> = {
  note: "pencil", info: "info", tip: "lightbulb", warning: "triangle-alert", danger: "octagon-alert",
};
const SPECS: readonly CalloutSpec[] = CALLOUT_TYPES.map((type) => ({ type, icon: ICONS[type] }));

function makeCallout(spec: CalloutSpec): DirectiveMacro {
  return {
    kind: "directive",
    name: spec.type,
    // Shared box class plus a colour modifier.
    containerClass: `cm-lp-callout cm-lp-callout-${spec.type}`,
    icon: spec.icon,
    editUI: calloutEditUI,
    exportFidelity: "preserve",
    slash: {
      labelKey: `palette.callout.${spec.type}`,
      keywords: `callout admonition ${spec.type}`,
      insert: `:::${spec.type}\n\n:::`,
      caret: spec.type.length + 4, // ":::" + type + "\n" → the blank body line
    },
    // Shared with the server export. It escapes input.
    htmlRender: calloutHtmlRender(spec.type),
  };
}

export const calloutMacros: readonly DirectiveMacro[] = SPECS.map(makeCallout);

// `:::foobar` renders as note.
export const noteCalloutMacro: DirectiveMacro = calloutMacros[0]!;
