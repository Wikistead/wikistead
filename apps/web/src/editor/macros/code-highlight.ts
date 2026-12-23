import { highlightTree } from "@lezer/highlight";
import { LanguageDescription } from "@codemirror/language";

// Highlight code fences outside the editor with its own language list and style. Grammars load
// async, so a fence is plain text first. Export waits for the DOM to settle.

let cache: Promise<{ langs: LanguageDescription[]; style: { style(tags: readonly unknown[]): string | null } }> | null = null;

// One dynamic import shared by every fence.
function shared() {
  cache ??= Promise.all([import("../markdown-config"), import("../everforest-highlight")]).then(([md, hl]) => ({
    langs: md.codeLanguages,
    style: hl.everforestHighlightStyle as unknown as { style(tags: readonly unknown[]): string | null },
  }));
  return cache;
}

// Only textContent is used, so code can never become markup.
export function highlightInto(codeEl: HTMLElement, code: string, langName: string): void {
  if (!langName || !code.trim()) return;
  void shared().then(async ({ langs, style }) => {
    const desc = LanguageDescription.matchLanguageName(langs, langName, true);
    if (!desc) return; // unknown language: keep the plain text
    const support = desc.support ?? (await desc.load());
    // The element may be gone or re-rendered by now.
    if (!codeEl.isConnected || codeEl.textContent !== code) return;
    const tree = support.language.parser.parse(code);
    const frag = document.createDocumentFragment();
    let pos = 0;
    const put = (from: number, to: number, cls: string | null) => {
      if (to <= from) return;
      const text = code.slice(from, to);
      if (!cls) { frag.appendChild(document.createTextNode(text)); return }
      const span = document.createElement("span");
      span.className = cls;
      span.textContent = text;
      frag.appendChild(span);
    };
    highlightTree(tree, style as never, (from, to, cls) => {
      put(pos, from, null);
      put(from, to, cls);
      pos = to;
    });
    put(pos, code.length, null);
    codeEl.replaceChildren(frag);
  }).catch(() => { /* failed grammar: stays plain */ });
}
