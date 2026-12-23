import type { DirectiveMacro } from "./registry";
import { todoHtmlRender } from "@wikistead/macro-render";

// `:::todo`: a promoted task list in a tinted container. The body stays a CM task list so checkboxes
// work. No `icon` (that would make it a display-only panel). It is created by promotion: `/todo`
// inserts a plain list first.
export const todoMacro: DirectiveMacro = {
  kind: "directive",
  name: "todo",
  // No slash entry, so reuse this name.
  nameKey: "palette.todoRing",
  containerClass: "cm-lp-callout cm-lp-todo",
  exportFidelity: "preserve",
  htmlRender: todoHtmlRender,
};
