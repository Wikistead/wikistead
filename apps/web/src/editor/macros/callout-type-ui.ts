import i18n from "../../i18n";
import type { CalloutType } from "@wikistead/macro-render";

// Callout type chip shared by the edit panel and badge picker. Styled by global callout-icons.css,
// since the badge menu mounts on document.body.
export function calloutTypeOption(ty: CalloutType, selected: boolean): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = `cm-lp-callout-type-opt cm-lp-callout-${ty}${selected ? " cm-lp-callout-type-opt-on" : ""}`;
  b.setAttribute("aria-pressed", String(selected));
  const ic = document.createElement("span");
  ic.className = "cm-lp-callout-panel-icon cm-lp-callout-type-opt-icon";
  ic.setAttribute("aria-hidden", "true");
  b.appendChild(ic);
  const name = document.createElement("span");
  name.className = "cm-lp-callout-type-opt-name";
  name.textContent = i18n.t(`calloutEdit.types.${ty}`);
  b.appendChild(name);
  return b;
}
