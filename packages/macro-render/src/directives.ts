import { parseDirectiveOpen, isDirectiveClose } from "./directive-parser.js";
import { html, joinSafe, unsafeHtml, type SafeHtml } from "./safe-html.js";
import { type MacroHtmlDescriptor, type MacroHtmlRegistry } from "./render.js";

// DOM-free HTML renderers for the built-in directives. The editor reuses them for export, and the
// server dispatches to them via builtinMacroRegistry().

// Splits a layout directive's body into its `:::name` items, tracking depth so a nested directive
// does not close the item early. `contentOffset` is where the trimmed content starts within `body`.
// The editor uses it to anchor nested macros (`data-mac-pos`).
export function parseLayoutItems(body: string, name: string): { label?: string; content: string; contentOffset: number }[] {
  const items: { label?: string; lines: string[]; firstLineStart: number }[] = [];
  let cur: { label?: string; lines: string[]; firstLineStart: number } | null = null;
  let depth = 0;
  let pos = 0;
  for (const line of body.split("\n")) {
    pos += line.length + 1; // start of the next line
    const open = parseDirectiveOpen(line);
    if (open) {
      if (depth === 0) {
        if (open.name === name) { cur = { label: open.label, lines: [], firstLineStart: pos }; items.push(cur); depth = 1; }
        continue; // other directives at the top level are ignored
      }
      cur!.lines.push(line); depth++;
      continue;
    }
    if (isDirectiveClose(line, 3)) {
      if (depth === 0) continue;
      depth--;
      if (depth === 0) cur = null; else cur!.lines.push(line);
      continue;
    }
    if (cur) cur.lines.push(line);
  }
  return items.map((i) => {
    const joined = i.lines.join("\n");
    let from = 0, to = joined.length;
    while (joined[from] === "\n") from++;
    while (to > from && joined[to - 1] === "\n") to--;
    return { label: i.label, content: joined.slice(from, to), contentOffset: i.firstLineStart + from };
  });
}

// Without `renderInner`, the raw content is emitted (escaped).
type Inner = ((md: string) => SafeHtml) | undefined;
const inner = (content: string, renderInner: Inner): SafeHtml | string => (renderInner ? renderInner(content) : content);

export function columnsHtmlRender(body: string, renderInner?: (md: string) => SafeHtml): SafeHtml {
  return html`<div class="columns">${joinSafe(
    parseLayoutItems(body, "column").map((c) => html`<div class="column">\n\n${inner(c.content, renderInner)}\n\n</div>`),
  )}</div>`;
}

// Each tab becomes a visible heading followed by its body.
export function tabsHtmlRender(body: string, renderInner?: (md: string) => SafeHtml): SafeHtml {
  return html`<div class="tabs">${joinSafe(
    parseLayoutItems(body, "tab").map(
      (t, i) => html`<section class="tab"><h3 class="tab-label">${t.label || `Tab ${i + 1}`}</h3>\n\n${inner(t.content, renderInner)}\n\n</section>`,
    ),
  )}</div>`;
}

// `:::details[More info]` → <details> with the label as <summary> (default "Details").
export function detailsHtmlRender(body: string, renderInner?: (md: string) => SafeHtml, label?: string): SafeHtml {
  const summary = label && label.trim() ? label.trim() : "Details";
  return html`<details><summary>${summary}</summary>\n\n${inner(body, renderInner)}\n\n</details>`;
}

// Each callout type is its own directive (:::note, :::info, ...). The editor's callout.ts uses this list.
export const CALLOUT_TYPES = ["note", "info", "tip", "warning", "danger"] as const;
export type CalloutType = (typeof CALLOUT_TYPES)[number];

export function calloutHtmlRender(type: string): (body: string, renderInner?: (md: string) => SafeHtml, label?: string) => SafeHtml {
  // The `[label]` is the callout title, escaped as text.
  return (body, renderInner, label) => {
    const title = label && label.trim() ? html`<div class="callout-title">${label.trim()}</div>\n` : html``;
    return html`<div class="callout callout-${type}">\n\n${title}${inner(body, renderInner)}\n\n</div>`;
  };
}

// :::todo wraps a GFM task list. The progress ring is editor-only and is not exported.
export function todoHtmlRender(body: string, renderInner?: (md: string) => SafeHtml): SafeHtml { return html`<div class="todo">\n\n${inner(body, renderInner)}\n\n</div>`; }

// A :::table body is HTML written by the table macro (cell text already escaped by cellTextToHtml).
// It is passed through as-is. The server export runs an allowlist sanitizer over the result.
export function tableHtmlRender(body: string): SafeHtml {
  return unsafeHtml(body);
}
// :::embed-page → a placeholder for the referenced page. The directive was formerly `:::transclude`.
export function transcludeHtmlRender(body: string): SafeHtml { return html`<div class="embed-page" data-page="${body.trim()}"></div>`; }
// External embeds export as a link, since the sanitizer forbids <iframe>. Only http(s) URLs become
// links. Anything else is plain text.
export function embedHtmlRender(body: string): SafeHtml {
  const url = body.trim();
  if (/^https?:\/\//i.test(url)) return html`<a class="embed-link" href="${url}" rel="noopener noreferrer nofollow" target="_blank">${url}</a>`;
  return html`<span class="embed-link">${url}</span>`;
}

// Fence macros export their source. Mermaid is a bundled extension in @wikistead/extensions.
export function plantumlHtmlRender(body: string): SafeHtml { return html`<pre class="plantuml">${body}</pre>`; }
export function excalidrawHtmlRender(): SafeHtml { return html`<div class="excalidraw-drawing">[Excalidraw drawing]</div>`; }

// exportFidelity must match each macro's registration in the editor.
export const builtinDirectiveDescriptors: Record<string, MacroHtmlDescriptor> = {
  columns: { exportFidelity: "preserve", htmlRender: columnsHtmlRender },
  tabs: { exportFidelity: "preserve", htmlRender: tabsHtmlRender },
  details: { exportFidelity: "preserve", htmlRender: detailsHtmlRender },
  todo: { exportFidelity: "preserve", htmlRender: todoHtmlRender },

  table: { exportFidelity: "preserve", htmlRender: tableHtmlRender },
  "embed-page": { exportFidelity: "preserve", htmlRender: transcludeHtmlRender }, // formerly `transclude`
  "embed-external": { exportFidelity: "degrade", htmlRender: embedHtmlRender }, // formerly `embed`
  ...Object.fromEntries(
    CALLOUT_TYPES.map((t) => [t, { exportFidelity: "preserve", htmlRender: calloutHtmlRender(t) } satisfies MacroHtmlDescriptor]),
  ),
};

export const builtinFenceDescriptors: Record<string, MacroHtmlDescriptor> = {
  // Always degraded on the server: no headless rendering, inline SVG or macro JS in the export.
  // Must match the editor registrations.
  plantuml: { exportFidelity: "degrade", htmlRender: plantumlHtmlRender },
  excalidraw: { exportFidelity: "degrade", htmlRender: excalidrawHtmlRender },
};

export function builtinMacroRegistry(): MacroHtmlRegistry {
  return {
    fence: (lang) => builtinFenceDescriptors[lang],
    directive: (name) => builtinDirectiveDescriptors[name],
  };
}
