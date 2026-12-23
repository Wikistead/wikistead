import type { Tooltip } from "@codemirror/view";

// Caret-context hint in CM's tooltip layer, shared by the vim `\` hint and the macro reveal hint.
export function contextHintTooltip(pos: number, text: string, testid: string): Tooltip {
  return {
    pos,
    above: true,
    strictSide: false,
    arrow: false,
    create: () => {
      const dom = document.createElement("div");
      dom.className = "lp-context-hint";
      dom.setAttribute("data-testid", testid);
      dom.textContent = text;
      return { dom };
    },
  };
}
