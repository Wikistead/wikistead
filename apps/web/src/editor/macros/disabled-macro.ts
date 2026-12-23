// Stand-in for a disabled extension's macro: a placeholder, then the source as text.
import { html } from "@wikistead/macro-render";
import { setDisabledMacroFactory, type FenceMacro, type DirectiveMacro, type Macro } from "./registry";
import { macroPlaceholder, PLACEHOLDER_ATTR } from "./placeholder";

function render(original: Macro, body: string): HTMLElement {
  const el = document.createElement("div");
  el.className = "cm-lp-macro cm-lp-macro-disabled";
  el.setAttribute("data-testid", "macro-disabled");
  const note = document.createElement("div");
  note.className = "cm-lp-macro-disabled-note";
  note.textContent = macroPlaceholder(original, "disabled");
  note.setAttribute(PLACEHOLDER_ATTR, "disabled");
  const pre = document.createElement("pre");
  pre.className = "cm-lp-macro-disabled-source";
  pre.textContent = body;
  el.append(note, pre);
  return el;
}

export function disabledMacro(original: Macro): Macro {
  const common = {
    exportFidelity: "preserve" as const,
    htmlRender: (body: string) => html`<pre><code>${body}</code></pre>`,
    nameKey: original.nameKey ?? original.slash?.labelKey,
  };
  if (original.kind === "fence") {
    const m: FenceMacro = {
      kind: "fence",
      lang: original.lang,
      ...common,
      foldable: false,
      summary: (body) => original.summary(body),
      liveRender: (body) => render(original, body),
    };
    return m;
  }
  const d = {
    kind: "directive",
    name: original.name,
    ...common,
    liveRender: (body: string) => render(original, body),
  } as unknown as DirectiveMacro;
  return d;
}

setDisabledMacroFactory((m) => disabledMacro(m));
