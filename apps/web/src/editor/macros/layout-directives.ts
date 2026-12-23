import type { DirectiveMacro, EditUI, EnterTarget, MacroContext } from "./registry";
import { asMacroSource } from "./registry";
import { parseDirectiveOpen } from "./directive-parser";
import i18n from "../../i18n";
import { renderMarkdownToDom, appendMarkdownInto, instanceKeyFor } from "./md-render";
// Parsing and export are in @wikistead/macro-render. This adds DOM rendering and editor metadata.
import { parseLayoutItems, columnsHtmlRender, tabsHtmlRender, detailsHtmlRender } from "@wikistead/macro-render";
import { macroPlaceholder, showPlaceholder } from "./placeholder";

export { parseLayoutItems };

// Columns and tabs are block atoms that never reveal raw source (raw lines can't stay side by side).
// Content is edited in inline islands (mountSlotEditIsland), structure via the ×/＋ controls.

export function columnsLiveRender(body: string, ctx?: MacroContext): HTMLElement {
  // The host renders from an offset in this body, since macros never see document positions.
  const renderInto = (el: HTMLElement, src: string, relativeOffset: number) => {
    el.classList.add("wks-prose");
    if (ctx?.renderMarkdown) el.appendChild(ctx.renderMarkdown(src, relativeOffset));
    else appendMarkdownInto(el, src); // static/preview
  };
  const row = document.createElement("div");
  row.className = "cm-lp-columns";
  row.setAttribute("data-testid", "macro-columns");
  const cols = parseLayoutItems(body, "column");
  // Zero slots would render zero height.
  if (cols.length === 0) {
    row.classList.add("cm-lp-macro-empty");
    showPlaceholder(row, columnsMacro, "empty-edit");
    return row;
  }
  for (const c of cols) {
    const col = document.createElement("div");
    col.className = "cm-lp-column";
    if (!c.content.trim()) col.classList.add("cm-lp-column-empty"); // hover affordance for an empty slot
    // The slot is untagged so clicking empty space selects the container.
    renderInto(col, c.content, c.contentOffset);
    row.appendChild(col);
  }
  return row;
}


// Where Ctrl+↵ lands, via the `enter` hook. Offsets are relative to the macro source.
function slotEnterTarget(source: string, itemName: string, index: number): EnterTarget | null {
  const body = bodyOfDirective(source);
  if (!body) return null;
  const items = parseLayoutItems(body.text, itemName);
  const item = items[Math.min(Math.max(index, 0), items.length - 1)];
  if (!item) return null;
  const from = body.offset + item.contentOffset;
  return { from, to: from + item.content.length };
}

// Slot offsets are body-relative, so find the body start.
function bodyOfDirective(source: string): { text: string; offset: number } | null {
  const nl = source.indexOf("\n");
  if (nl < 0) return null;
  const open = parseDirectiveOpen(source.slice(0, nl));
  if (!open) return null;
  const rest = source.slice(nl + 1);
  const closeAt = rest.lastIndexOf("\n:");
  return { text: closeAt >= 0 ? rest.slice(0, closeAt) : rest, offset: nl + 1 };
}

export const columnsMacro: DirectiveMacro = {
  kind: "directive",
  name: "columns",
  exportFidelity: "preserve",
  slash: {
    labelKey: "palette.columns",
    keywords: "columns layout grid side-by-side",
    insert: "::::columns\n:::column\n\n:::\n:::column\n\n:::\n::::",
    caret: 22, // first column's blank body line
  },
  liveRender: columnsLiveRender,
  // Ctrl+↵ enters the first column.
  enter: (source) => slotEnterTarget(source, "column", 0),
  htmlRender: columnsHtmlRender,
};

// Summary input and body editor. Each change is one replaceSource.
const detailsEditUI: EditUI = {
  present: "inline",
  sourceScope: "block", // rewrites the fence head too
  mount(container, source, _ctx, save, editEnv) {
    const lines = source.split("\n");
    const open = parseDirectiveOpen(lines[0] ?? "");
    let label = open?.label ?? "";
    let body = lines.slice(1, Math.max(1, lines.length - 1)).join("\n");
    const commit = () => save(asMacroSource(`:::details${label ? `[${label}]` : ""}\n${body}\n:::`));
    const wrap = document.createElement("div");
    wrap.className = "cm-lp-callout-edit"; // shared panel styles
    wrap.setAttribute("data-testid", "details-editui");
    const title = document.createElement("div");
    title.className = "cm-lp-callout-edit-title";
    title.textContent = i18n.t("detailsEdit.title");
    const field = (labelText: string): HTMLLabelElement => {
      const f = document.createElement("label");
      f.className = "cm-lp-callout-edit-field";
      const cap = document.createElement("span");
      cap.className = "cm-lp-callout-edit-cap";
      cap.textContent = labelText;
      f.appendChild(cap);
      return f;
    };
    const summaryField = field(i18n.t("detailsEdit.summary"));
    const summaryIn = document.createElement("input");
    summaryIn.type = "text";
    summaryIn.className = "cm-lp-callout-edit-label";
    summaryIn.value = label;
    summaryIn.placeholder = "Details";
    summaryIn.setAttribute("data-testid", "details-edit-summary");
    summaryIn.addEventListener("change", () => {
      // Strip characters that break `:::details[…]`. An empty value keeps the old label.
      const next = summaryIn.value.replace(/[\[\]]/g, "").replace(/[\r\n]+/g, " ").trim();
      if (next) label = next;
      summaryIn.value = label;
      commit();
    });
    summaryField.appendChild(summaryIn);
    const bodyField = field(i18n.t("detailsEdit.content"));
    // Host surface (vim, palette, completion). Unit tests have none and get a textarea.
    const surface = editEnv?.mountSurface?.({
      parent: bodyField,
      doc: asMacroSource(body),
      kind: "markdown",
      testid: "details-edit-body",
      onCommit: (v) => { body = v; commit(); },
    });
    let bodyTa: HTMLTextAreaElement | null = null;
    if (!surface) {
      bodyTa = document.createElement("textarea");
      bodyTa.rows = 6;
      bodyTa.className = "cm-lp-callout-edit-body";
      bodyTa.value = body;
      bodyTa.spellcheck = false;
      bodyTa.setAttribute("data-testid", "details-edit-body");
      bodyTa.addEventListener("change", () => { body = bodyTa!.value; commit(); });
      bodyField.appendChild(bodyTa);
    }
    wrap.append(title, summaryField, bodyField);
    container.appendChild(wrap);
    const f = setTimeout(() => (surface ? surface.focus() : bodyTa?.focus()), 0);
    return {
      destroy() { clearTimeout(f); surface?.destroy(); wrap.remove(); },
      // The surface takes vim's insert→normal Escape.
      handlesEscape: () => surface?.inVimInsert() ?? false,
    };
  },
};

export const detailsMacro: DirectiveMacro = {
  kind: "directive",
  name: "details",
  containerClass: "cm-lp-details",
  collapsible: true, // caret away shows "▸ summary"
  // ✎ / Ctrl+↵ open the panel. Source mode is the raw path.
  editUI: detailsEditUI,
  exportFidelity: "preserve",
  slash: {
    labelKey: "palette.details",
    keywords: "details collapsible summary fold accordion toggle",
    insert: ":::details[Summary]\n\n:::",
    caret: 20, // blank body line
  },
  htmlRender: detailsHtmlRender,
};

// Active tab per instance key, kept across re-renders. Display state only. A module map is safe
// since rendering is synchronous.
const tabActiveIndex = new Map<string, number>();

// Lets the island host record a tab switch before committing: the commit rebuilds the widget,
// possibly before the tab's mousedown runs.
export function setActiveTabIndex(base: number, i: number): void {
  // Same key function as render.
  const key = instanceKeyFor(base);
  if (key) tabActiveIndex.set(key, i);
}

export function tabsLiveRender(body: string, ctx?: MacroContext): HTMLElement {
  // Keyed by the host's instance key.
  const key = ctx?.instanceKey ?? null;
  const items = parseLayoutItems(body, "tab");
  const wrap = document.createElement("div");
  wrap.className = "cm-lp-tabs";
  wrap.setAttribute("data-testid", "macro-tabs");
  // Zero tabs would render zero height.
  if (items.length === 0) {
    wrap.classList.add("cm-lp-macro-empty");
    showPlaceholder(wrap, tabsMacro, "empty-edit");
    return wrap;
  }
  const bar = document.createElement("div");
  bar.className = "cm-lp-tabbar";
  const panels = document.createElement("div");
  panels.className = "cm-lp-tabpanels";
  items.forEach((t, i) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "cm-lp-tab";
    btn.textContent = t.label || `Tab ${i + 1}`;
    const panel = document.createElement("div");
    panel.className = "cm-lp-tabpanel";
    // print.css shows every panel, labelled from this.
    panel.setAttribute("data-tab-label", t.label || `Tab ${i + 1}`);
    if (!t.content.trim()) panel.classList.add("cm-lp-tabpanel-empty");
    if (ctx?.renderMarkdown) { panel.classList.add("wks-prose"); panel.appendChild(ctx.renderMarkdown(t.content, t.contentOffset)); }
    else appendMarkdownInto(panel, t.content); // static/preview
    const activate = () => {
      for (const b of Array.from(bar.children)) b.classList.toggle("cm-lp-tab-active", b === btn);
      for (const p of Array.from(panels.children)) (p as HTMLElement).classList.toggle("cm-lp-tabpanel-active", p === panel);
      if (key != null) tabActiveIndex.set(key, i);
    };
    // stopPropagation: a tab click doesn't enter the atom.
    btn.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); activate(); });
    bar.appendChild(btn);
    panels.appendChild(panel);
    // Restore the remembered tab, clamped.
    const wantActive = Math.min(key != null ? (tabActiveIndex.get(key) ?? 0) : 0, items.length - 1);
    if (i === wantActive) activate();
  });
  wrap.append(bar, panels);
  return wrap;
}

// Enter the shown tab, or the first without an instance key.
export function tabsEnterTarget(source: string, base: number | null): EnterTarget | null {
  const key = instanceKeyFor(base);
  const active = key != null ? (tabActiveIndex.get(key) ?? 0) : 0;
  return slotEnterTarget(source, "tab", active);
}

export const tabsMacro: DirectiveMacro = {
  kind: "directive",
  name: "tabs",
  exportFidelity: "preserve",
  slash: {
    labelKey: "palette.tabs",
    keywords: "tabs tabbed panels sections",
    insert: "::::tabs\n:::tab[Tab 1]\n\n:::\n:::tab[Tab 2]\n\n:::\n::::",
    caret: 23, // first tab's blank body line
  },
  liveRender: tabsLiveRender,
  enter: (source, ctx) => tabsEnterTarget(source, ctx?.anchor ?? null),
  // Export: each tab becomes a heading plus body.
  htmlRender: tabsHtmlRender,
};
