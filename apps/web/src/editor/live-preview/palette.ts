import { EditorView, ViewPlugin, showTooltip, keymap, type Tooltip, type TooltipView } from "@codemirror/view";
import { StateField, StateEffect, EditorSelection, Facet, Prec, type EditorState, type Extension } from "@codemirror/state";
import { Vim, getCM } from "@replit/codemirror-vim";
import i18n from "../../i18n";
import { INLINE_FORMATS, insertLink, unlink, type InlineFormat, type ImageUploader } from "./commands";
import { uploadFiles } from "./image-drop";
import { orderByRecency, recordUse } from "./palette-recency";
import { contextHintTooltip } from "./hint";
import { registeredMacros } from "../macros";
import { paletteIcon } from "./palette-icons";
// The page-picker hook is in decorations.ts so "change target" can reuse it. Without it, embed-page
// inserts the raw template.
import { pageEmbedPicker, embedUrlPrompt, type PageEmbedPicker, type EmbedUrlPrompt, tagPrompt, type TagPrompt, memberMentionPicker, type MemberMentionPicker } from "./decorations";
import { escLinkText, pageLinkMarkdown } from "./paste-linkify";

// Slash command palette, opened by `/` at a line start or after whitespace. A command replaces the
// "/query" token with a Markdown template. Rendered in CM's tooltip layer, since CM removes nodes
// injected into view.dom.

interface PaletteCommand {
  id: string;
  label: () => string; // JP display name
  alias: string; // short English name, also used for filtering without switching IME
  keywords: string; // extra English filter terms (lowercase)
  insert: string; // the Markdown template inserted in place of the "/query" token
  caret: number | [number, number]; // caret offset (or selection range) within `insert`
  action?: (view: EditorView) => void; // custom action instead of a template insert (e.g. image picker)
  icon?: string; // optional inline-SVG override. Without it paletteIcon(id) supplies a per-kind icon
}

// File pickers, set when an uploader exists. `/image` and `/file` are hidden without them. `file`
// accepts anything, since phones have no drag and drop.
interface UploadPickers { image(): void; file(): void }
const imageUploader = Facet.define<UploadPickers | null, UploadPickers | null>({
  combine: (vals) => vals.find((v) => v != null) ?? null,
});

// Host hook for "Insert template": calls back with the chosen body, or null. Gates the command.
export type TemplateInsertPicker = (onInsert: (body: string | null) => void) => void;
const templateInsertPicker = Facet.define<TemplateInsertPicker | null, TemplateInsertPicker | null>({
  combine: (vals) => vals.find((v) => v != null) ?? null,
});

export type { PageEmbedPicker };

// Template commands place the caret in the content. Action commands run a function.
const COMMANDS: PaletteCommand[] = [
  { id: "h1", label: () => i18n.t("palette.h1"), alias: "h1", keywords: "heading title #", insert: "# ", caret: 2 },
  { id: "h2", label: () => i18n.t("palette.h2"), alias: "h2", keywords: "heading subtitle ##", insert: "## ", caret: 3 },
  { id: "h3", label: () => i18n.t("palette.h3"), alias: "h3", keywords: "heading ###", insert: "### ", caret: 4 },
  { id: "ul", label: () => i18n.t("palette.bulletList"), alias: "list", keywords: "bullet unordered dash", insert: "- ", caret: 2 },
  { id: "ol", label: () => i18n.t("palette.numberedList"), alias: "1. list", keywords: "numbered ordered", insert: "1. ", caret: 3 },
  // Plain GFM task list. The rich :::todo form is below.
  { id: "todo", label: () => i18n.t("palette.todoList"), alias: "todo", keywords: "task checklist checkbox todo done タスク チェック 進捗 やること", insert: "- [ ] ", caret: 6 },
  // The caret lands inside the `[]` title.
  { id: "todo-ring", label: () => i18n.t("palette.todoRing"), alias: "todo ring", keywords: "todo ring progress タスク 進捗 リング 見出し付き", insert: ":::todo[]\n- [ ] \n:::", caret: 8 },
  { id: "quote", label: () => i18n.t("palette.quote"), alias: "quote", keywords: "blockquote citation", insert: "> ", caret: 2 },
  { id: "code", label: () => i18n.t("palette.codeBlock"), alias: "code", keywords: "code block fenced pre", insert: "```\n\n```", caret: 4 },
  { id: "table", label: () => i18n.t("palette.table"), alias: "table", keywords: "grid", insert: "| Column | Column |\n| --- | --- |\n| Cell | Cell |", caret: [2, 8] },
  // `***` here. `---` under a text line would make it a setext heading.
  { id: "divider", label: () => i18n.t("palette.divider"), alias: "divider", keywords: "rule hr separator line", insert: "***\n", caret: 4 },
  // Empty selection inserts "[](url)" with "url" selected.
  { id: "link", label: () => i18n.t("palette.link"), alias: "link", keywords: "url href anchor hyperlink", insert: "", caret: 0, action: (view) => insertLink(view) },
  { id: "unlink", label: () => i18n.t("palette.unlink"), alias: "unlink", keywords: "remove link unlink href", insert: "", caret: 0, action: (view) => unlink(view) },
];

// Frontmatter is only valid at position 0, so this is an action: jump to it or insert `tags: []`.
const PAGE_TAGS_COMMAND: PaletteCommand = {
  id: "page-tags",
  label: () => i18n.t("palette.pageTags"),
  alias: "tags",
  keywords: "tags tag frontmatter properties label タグ ラベル プロパティ",
  insert: "",
  caret: 0,
  action: (view) => {
    const doc = view.state.doc.toString();
    if (/^---[ \t]*\r?\n/.test(doc)) {
      // Moving the caret inside the fence reveals the raw frontmatter.
      const pos = view.state.doc.line(Math.min(2, view.state.doc.lines)).from;
      view.dispatch({ selection: EditorSelection.cursor(Math.min(pos, view.state.doc.length)), scrollIntoView: true });
    } else {
      view.dispatch({ changes: { from: 0, insert: "---\ntags: []\n---\n" }, selection: EditorSelection.cursor(11), scrollIntoView: true });
    }
    requestAnimationFrame(() => view.focus());
  },
};

// The image is inserted at the caret (see imageInsert).
const IMAGE_COMMAND: PaletteCommand = {
  id: "image",
  label: () => i18n.t("palette.image"),
  alias: "image",
  keywords: "img picture photo attachment upload",
  insert: "",
  caret: 0,
  action: (view) => view.state.facet(imageUploader)?.image(),
};

// Images insert as images, other files as attachment links.
const FILE_COMMAND: PaletteCommand = {
  id: "file",
  label: () => i18n.t("palette.file"),
  alias: "file",
  keywords: "file attach attachment upload pdf document paperclip ファイル 添付 てんぷ アップロード",
  insert: "",
  caret: 0,
  action: (view) => view.state.facet(imageUploader)?.file(),
};

// Built at call time so it does not depend on macro registration order.
function macroCommands(): PaletteCommand[] {
  return registeredMacros()
    .filter((m) => m.slash)
    .map((m) => ({
      id: "macro:" + (m.kind === "fence" ? m.lang : m.name),
      label: () => i18n.t(m.slash!.labelKey),
      alias: m.kind === "fence" ? m.lang : m.name,
      keywords: m.slash!.keywords,
      insert: m.slash!.insert,
      caret: m.slash!.caret ?? m.slash!.insert.length,
    }));
}

// All ids regardless of gating, for the icon coverage test.
export function allPaletteCommandIdsForCoverage(): string[] {
  return [
    ...COMMANDS.map((c) => c.id),
    PAGE_TAGS_COMMAND.id, IMAGE_COMMAND.id, FILE_COMMAND.id, PAGE_LINK_COMMAND.id, INSERT_TEMPLATE_COMMAND.id,
    ...macroCommands().map((c) => c.id),
  ];
}

// Gated commands appear only when their host hook is set.
function commandList(state: EditorState): PaletteCommand[] {
  const picker = state.facet(pageEmbedPicker);
  const urlPrompt = state.facet(embedUrlPrompt);
  const tPrompt = state.facet(tagPrompt);
  const macros = macroCommands().map((c) => {
    // With a page picker, embed-page opens it instead of inserting a raw template.
    if (picker && c.id === "macro:embed-page") return { ...c, action: (view: EditorView) => openEmbedPagePicker(view, picker) };
    // Same URL modal as Ctrl+Enter retargeting.
    if (urlPrompt && c.id === "macro:embed-external") return { ...c, action: (view: EditorView) => openEmbedExternalPrompt(view, urlPrompt) };
    // With a tag picker, tagged opens it and inserts a complete block.
    if (tPrompt && c.id === "macro:tagged") return { ...c, action: (view: EditorView) => openTaggedPrompt(view, tPrompt) };
    return c;
  });
  const base = [...COMMANDS, ...macros];
  // "Page link" reuses the embed picker and inserts `[title](/p/id)`.
  const withPageLink = picker ? [...base, { ...PAGE_LINK_COMMAND, action: (view: EditorView) => openPageLinkPicker(view, picker) }] : base;
  const withPageTags = [...withPageLink, PAGE_TAGS_COMMAND];
  const withImage = state.facet(imageUploader) ? [...withPageTags, IMAGE_COMMAND, FILE_COMMAND] : withPageTags;
  const tplPicker = state.facet(templateInsertPicker);
  return tplPicker
    ? [...withImage, { ...INSERT_TEMPLATE_COMMAND, action: (view: EditorView) => openTemplateInsert(view, tplPicker) }]
    : withImage;
}

const PAGE_LINK_COMMAND: PaletteCommand = {
  id: "page-link",
  label: () => i18n.t("palette.pageLink"),
  alias: "page link",
  keywords: "page link internal wiki ページ リンク 内部 ないぶ",
  insert: "",
  caret: 0,
};

const INSERT_TEMPLATE_COMMAND: PaletteCommand = {
  id: "insert-template",
  label: () => i18n.t("palette.insertTemplate"),
  alias: "template",
  keywords: "template insert reuse snippet boilerplate",
  insert: "",
  caret: 0,
};

function openTemplateInsert(view: EditorView, open: TemplateInsertPicker): void {
  open((body) => {
    if (body == null) { view.focus(); return; }
    const at = view.state.selection.main.head;
    view.dispatch({ changes: { from: at, insert: body }, selection: EditorSelection.cursor(at + body.length), scrollIntoView: true });
    view.focus();
  });
}

// Inserts `:::embed-page` at the caret, leaving it at the block start so the card renders instead of
// raw source. Also drops vim out of insert mode: there is nothing left to type.
function openEmbedPagePicker(view: EditorView, open: PageEmbedPicker): void {
  open((pageId) => {
    if (!pageId) { view.focus(); return; }
    const at = view.state.selection.main.head;
    const needsNl = at < view.state.doc.length && view.state.doc.sliceString(at, at + 1) !== "\n";
    const insert = `:::embed-page\n${pageId}\n:::${needsNl ? "\n" : ""}`;
    view.dispatch({ changes: { from: at, insert }, selection: EditorSelection.cursor(at), scrollIntoView: true });
    const cm = getCM(view);
    if (cm?.state.vim?.insertMode) { try { Vim.handleKey(cm, "<Esc>", "mapping"); } catch { /* vim unavailable */ } }
    view.dispatch({ selection: EditorSelection.cursor(at) }); // vim's Esc moves the caret left, so put it back
    // The picker restores focus to its trigger after we return, so refocus next frame. CM rebuilds
    // view.dom.className on focus, dropping vim's cursor-blanking class, so reselect a frame later.
    requestAnimationFrame(() => {
      view.focus();
      requestAnimationFrame(() => { if (!view.dom.isConnected) return; view.dispatch({ selection: EditorSelection.cursor(Math.min(at, view.state.doc.length)) }); });
    });
  });
}

// Inserts `[title](/p/<id>)`. `[[` is only an input trigger and is never saved. `replace` is re-checked at
// pick time because the doc may have changed. Cancel keeps the typed `[[`.
function openPageLinkPicker(view: EditorView, open: PageEmbedPicker, replace?: { from: number; to: number }): void {
  open((pageId, title) => {
    if (!pageId) { view.focus(); return; }
    const insert = pageLinkMarkdown(pageId, title);
    const head = view.state.selection.main.head;
    const r = replace && replace.to <= view.state.doc.length && view.state.sliceDoc(replace.from, replace.to) === "[["
      ? replace
      : { from: head, to: head };
    view.dispatch({ changes: { from: r.from, to: r.to, insert }, selection: EditorSelection.cursor(r.from + insert.length), scrollIntoView: true });
    view.focus();
  });
}

// Typed `[[` opens the page picker. Pasted `[[` stays text and a third `[` does not re-fire.
export function pageLinkTrigger(): Extension {
  return EditorView.updateListener.of((u) => {
    if (!u.docChanged || u.state.readOnly) return;
    if (!u.transactions.some((tr) => tr.isUserEvent("input.type"))) return;
    const picker = u.state.facet(pageEmbedPicker);
    if (!picker) return;
    const sel = u.state.selection.main;
    if (!sel.empty || sel.head < 2) return;
    if (u.state.sliceDoc(sel.head - 2, sel.head) !== "[[") return;
    if (sel.head >= 3 && u.state.sliceDoc(sel.head - 3, sel.head - 2) === "[") return; // `[[[`: already fired
    openPageLinkPicker(u.view, picker, { from: sel.head - 2, to: sel.head });
  });
}

// Typed `@` at a word start opens the member picker and inserts `[@Name](/members/<id>)` (opaque id,
// never an email). Same word-start rule as the comment composer, so `alice@example.com` is ignored.
const MENTION_OPENERS = /[\s([{<"'|,;:]/;
export function mentionTrigger(): Extension {
  return EditorView.updateListener.of((u) => {
    if (!u.docChanged || u.state.readOnly) return;
    if (!u.transactions.some((tr) => tr.isUserEvent("input.type"))) return;
    const picker = u.state.facet(memberMentionPicker);
    if (!picker) return;
    const sel = u.state.selection.main;
    if (!sel.empty || sel.head < 1) return;
    if (u.state.sliceDoc(sel.head - 1, sel.head) !== "@") return;
    const before = sel.head >= 2 ? u.state.sliceDoc(sel.head - 2, sel.head - 1) : "";
    if (before !== "" && !MENTION_OPENERS.test(before)) return; // mid-word: an email address, a handle
    openMemberMentionPicker(u.view, picker, { from: sel.head - 1, to: sel.head });
  });
}

function openMemberMentionPicker(view: EditorView, open: MemberMentionPicker, at: { from: number; to: number }): void {
  open((member) => {
    if (!member) { view.focus(); return; }
    const name = member.displayName.trim() || member.memberId;
    const insert = `[@${escLinkText(name)}](/members/${member.memberId})`;
    const head = view.state.selection.main.head;
    const r = at.to <= view.state.doc.length && view.state.sliceDoc(at.from, at.to) === "@" ? at : { from: head, to: head };
    view.dispatch({ changes: { from: r.from, to: r.to, insert }, selection: EditorSelection.cursor(r.from + insert.length), scrollIntoView: true });
    view.focus();
  });
}

// URL modal for `:::embed-external`. Caret and focus handling works as in openEmbedPagePicker.
function openEmbedExternalPrompt(view: EditorView, prompt: EmbedUrlPrompt): void {
  prompt("", (url) => {
    if (url == null || url.trim() === "") { view.focus(); return; }
    const at = view.state.selection.main.head;
    const needsNl = at < view.state.doc.length && view.state.doc.sliceString(at, at + 1) !== "\n";
    const insert = `:::embed-external\n${url.trim()}\n:::${needsNl ? "\n" : ""}`;
    view.dispatch({ changes: { from: at, insert }, selection: EditorSelection.cursor(at), scrollIntoView: true });
    const cm = getCM(view);
    if (cm?.state.vim?.insertMode) { try { Vim.handleKey(cm, "<Esc>", "mapping"); } catch { /* vim unavailable */ } }
    view.dispatch({ selection: EditorSelection.cursor(at) });
    requestAnimationFrame(() => {
      view.focus();
      requestAnimationFrame(() => { if (!view.dom.isConnected) return; view.dispatch({ selection: EditorSelection.cursor(Math.min(at, view.state.doc.length)) }); });
    });
  });
}

// From the tag picker.
function openTaggedPrompt(view: EditorView, prompt: TagPrompt): void {
  prompt((tag) => {
    if (tag == null || tag.trim() === "") { view.focus(); return; }
    const at = view.state.selection.main.head;
    // tagged shows raw source under the caret, so put the caret on the next line.
    const insert = `:::tagged\n${tag.trim()}\n:::\n`;
    const after = at + insert.length;
    view.dispatch({ changes: { from: at, insert }, selection: EditorSelection.cursor(after), scrollIntoView: true });
    const cm = getCM(view);
    if (cm?.state.vim?.insertMode) { try { Vim.handleKey(cm, "<Esc>", "mapping"); } catch { /* vim unavailable */ } }
    requestAnimationFrame(() => view.focus());
  });
}

function filterCommands(state: EditorState, query: string): PaletteCommand[] {
  const q = query.trim().toLowerCase();
  const list = commandList(state);
  const matched = !q
    ? list
    : list.filter(
        (c) => c.label().toLowerCase().includes(q) || c.alias.toLowerCase().includes(q) || c.keywords.includes(q),
      );
  // Recently used first.
  return orderByRecency("insert", matched, (c) => c.id);
}

// scrollTop, because scrollIntoView is unreliable for a position:fixed tooltip. It runs a frame late because
// CM applies the capped height after render.
function keepInView(container: HTMLElement, row: HTMLElement | null): void {
  if (!row) return;
  requestAnimationFrame(() => {
    const top = row.offsetTop;
    const bottom = top + row.offsetHeight;
    if (top < container.scrollTop) container.scrollTop = top;
    else if (bottom > container.scrollTop + container.clientHeight) container.scrollTop = bottom - container.clientHeight;
  });
}

interface PaletteState { from: number; query: string; index: number }

const moveSelection = StateEffect.define<number>(); // +1 / -1
const dismissPalette = StateEffect.define<null>();

// Esc hides the palette but keeps the text. Typing re-arms it.
const dismissedField = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    if (tr.effects.some((e) => e.is(dismissPalette))) return true;
    if (tr.docChanged) return false;
    return value;
  },
});

// The "/query" token before the caret. `/` must start a line or follow whitespace, so "and/or" does
// not count.
function detect(state: EditorView["state"]): { from: number; query: string } | null {
  if (state.readOnly) return null;
  const sel = state.selection.main;
  if (!sel.empty) return null; // decoration-on-selection is the decorate palette's job
  const line = state.doc.lineAt(sel.head);
  const before = state.doc.sliceString(line.from, sel.head);
  const m = /(?:^|\s)\/([\p{L}\p{N}-]*)$/u.exec(before);
  if (!m) return null;
  const query = m[1] ?? "";
  return { from: sel.head - query.length - 1, query }; // position of the "/"
}

const paletteField = StateField.define<PaletteState | null>({
  create: () => null,
  update(value, tr) {
    if (tr.state.field(dismissedField)) return null;
    const d = detect(tr.state);
    if (!d) return null;
    const matches = filterCommands(tr.state, d.query);
    if (matches.length === 0) return null; // no command → behave as plain text
    let index = value && value.query === d.query ? value.index : 0;
    for (const e of tr.effects) if (e.is(moveSelection)) index += e.value;
    index = ((index % matches.length) + matches.length) % matches.length; // wrap
    return { from: d.from, query: d.query, index };
  },
  provide: (f) =>
    showTooltip.computeN([f, dismissedField], (state) => {
      const v = state.field(f);
      return v ? [paletteTooltip(f, v.from)] : [];
    }),
});

function applyAt(view: EditorView, cmd: PaletteCommand): void {
  const v = view.state.field(paletteField);
  if (!v) return;
  recordUse("insert", cmd.id);
  const head = view.state.selection.main.head;
  if (cmd.action) {
    // Remove the token first. The async result goes in at the caret.
    view.dispatch({ changes: { from: v.from, to: head, insert: "" }, selection: EditorSelection.cursor(v.from) });
    view.focus();
    cmd.action(view);
    return;
  }
  const at = v.from;
  const selection = Array.isArray(cmd.caret)
    ? EditorSelection.range(at + cmd.caret[0], at + cmd.caret[1])
    : EditorSelection.cursor(at + cmd.caret);
  // No render-active state for diagram fences: that would open the edit UI instead of raw source.
  view.dispatch({ changes: { from: v.from, to: head, insert: cmd.insert }, selection, scrollIntoView: true });
  view.focus();
}

function paletteTooltip(field: StateField<PaletteState | null>, from: number): Tooltip {
  return {
    pos: from,
    above: false,
    strictSide: false,
    arrow: false,
    create: (view): TooltipView => {
      const dom = document.createElement("div");
      dom.className = "lp-palette";
      dom.setAttribute("data-testid", "slash-palette");
      const render = () => {
        const v = view.state.field(field);
        if (!v) return;
        const matches = filterCommands(view.state, v.query);
        dom.replaceChildren();
        let selectedRow: HTMLElement | null = null;
        matches.forEach((cmd, i) => {
          const row = document.createElement("button");
          row.type = "button";
          row.className = "lp-palette-row" + (i === v.index ? " is-selected" : "");
          row.setAttribute("data-testid", `slash-item-${cmd.id}`);
          if (i === v.index) { row.setAttribute("data-selected", "true"); selectedRow = row; }
          const icon = document.createElement("span");
          icon.className = "lp-palette-icon";
          icon.setAttribute("aria-hidden", "true");
          icon.innerHTML = cmd.icon ?? paletteIcon(cmd.id); // trusted constant SVG (no user input)
          const name = document.createElement("span");
          name.className = "lp-palette-name";
          name.textContent = cmd.label();
          const alias = document.createElement("span");
          alias.className = "lp-palette-alias";
          alias.textContent = cmd.alias;
          row.append(icon, name, alias);
          // mousedown + preventDefault keeps editor focus and selection
          row.addEventListener("mousedown", (e) => { e.preventDefault(); applyAt(view, cmd); });
          dom.appendChild(row);
        });
        keepInView(dom, selectedRow as HTMLElement | null);
      };
      render();
      return {
        dom,
        update: (u) => { if (u.docChanged || u.state.field(field) !== u.startState.field(field)) render(); },
      };
    },
  };
}

// Consumed only while a palette is open. Ctrl-j/k because browsers reserve Ctrl+N; closed handlers
// return false so Ctrl-k still reaches global search.
const paletteKeymap = Prec.highest(
  keymap.of([
    { key: "/", run: openDecorateOnSlash },
    { key: "ArrowDown", run: (v) => move(v, +1) },
    { key: "ArrowUp", run: (v) => move(v, -1) },
    { key: "Ctrl-j", run: (v) => move(v, +1) },
    { key: "Ctrl-k", run: (v) => move(v, -1) },
    { key: "Tab", run: (v) => move(v, +1) },
    { key: "Shift-Tab", run: (v) => move(v, -1) },
    { key: "Enter", run: chooseSelected },
    { key: "Escape", run: dismiss },
    // Decorate palette keys are in decorateKeys, which must run before vim.
  ]),
);

function isOpen(view: EditorView): boolean {
  return view.state.field(paletteField, false) != null;
}
function move(view: EditorView, delta: number): boolean {
  if (isOpen(view)) { view.dispatch({ effects: moveSelection.of(delta) }); return true; }
  if (isDecorateOpen(view)) { view.dispatch({ effects: moveDecorate.of(delta) }); return true; }
  return false;
}
function chooseSelected(view: EditorView): boolean {
  const v = view.state.field(paletteField, false);
  if (v) { const cmd = filterCommands(view.state, v.query)[v.index]; if (cmd) applyAt(view, cmd); return true; }
  return chooseDecorate(view);
}
function dismiss(view: EditorView): boolean {
  if (isOpen(view)) { view.dispatch({ effects: dismissPalette.of(null) }); return true; }
  if (isDecorateOpen(view)) { view.dispatch({ effects: closeDecorate.of(null) }); return true; }
  return false;
}

// ── Selection (decorate) palette ───────────────────────────────────────────
// Inline formats on the selection: vim visual `\`, `/` with a selection, "⋯" or right-click.
const DECORATE = INLINE_FORMATS;
// Recency changes only on apply, which closes the palette, so indexes are stable while open.
function decorateList(): InlineFormat[] {
  return orderByRecency("decorate", DECORATE, (f) => f.id);
}

const openDecorate = StateEffect.define<{ from: number }>();
const moveDecorate = StateEffect.define<number>();
const closeDecorate = StateEffect.define<null>();

// Used to hide the macro hint.
export function isPaletteOpen(state: EditorState): boolean {
  return state.field(paletteField, false) != null || state.field(decorateField, false) != null;
}

const decorateField = StateField.define<{ from: number; index: number } | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(openDecorate)) return { from: e.value.from, index: 0 };
      if (e.is(closeDecorate)) return null;
    }
    if (!value) return null;
    // Close once the selection collapses or the doc changes.
    if (tr.docChanged || tr.newSelection.main.empty) return null;
    let index = value.index;
    for (const e of tr.effects) if (e.is(moveDecorate)) index += e.value;
    index = ((index % DECORATE.length) + DECORATE.length) % DECORATE.length;
    return { from: value.from, index };
  },
  provide: (f) =>
    showTooltip.computeN([f], (state) => {
      const v = state.field(f);
      return v ? [decorateTooltip(f, v.from)] : [];
    }),
});

function isDecorateOpen(view: EditorView): boolean {
  return view.state.field(decorateField, false) != null;
}
function applyDecorate(view: EditorView, cmd: InlineFormat): void {
  if (!isDecorateOpen(view)) return;
  recordUse("decorate", cmd.id);
  cmd.run(view); // the doc change closes the palette
}

function decorateTooltip(field: StateField<{ from: number; index: number } | null>, from: number): Tooltip {
  return {
    pos: from,
    above: true,
    strictSide: false,
    arrow: false,
    create: (view): TooltipView => {
      const dom = document.createElement("div");
      dom.className = "lp-palette";
      dom.setAttribute("data-testid", "decorate-palette");
      const render = () => {
        const v = view.state.field(field);
        if (!v) return;
        dom.replaceChildren();
        let selectedRow: HTMLElement | null = null;
        decorateList().forEach((cmd, i) => {
          const row = document.createElement("button");
          row.type = "button";
          row.className = "lp-palette-row" + (i === v.index ? " is-selected" : "");
          row.setAttribute("data-testid", `decorate-item-${cmd.id}`);
          if (i === v.index) { row.setAttribute("data-selected", "true"); selectedRow = row; }
          const name = document.createElement("span");
          name.className = "lp-palette-name";
          name.textContent = i18n.t(cmd.labelKey);
          const alias = document.createElement("span");
          alias.className = "lp-palette-alias";
          alias.textContent = cmd.mnemonic;
          row.append(name, alias);
          row.addEventListener("mousedown", (e) => { e.preventDefault(); applyDecorate(view, cmd); });
          dom.appendChild(row);
        });
        keepInView(dom, selectedRow as HTMLElement | null);
      };
      render();
      return {
        dom,
        update: (u) => { if (u.state.field(field) !== u.startState.field(field)) render(); },
      };
    },
  };
}

function chooseDecorate(view: EditorView): boolean {
  const v = view.state.field(decorateField, false);
  if (!v) return false;
  const cmd = decorateList()[v.index];
  if (cmd) applyDecorate(view, cmd);
  return true;
}

const isVimVisual = (view: EditorView): boolean => !!getCM(view)?.state.vim?.visualMode;

// `/` with a selection opens the decorate palette, except in vim normal/visual, where `/` is search.
function openDecorateOnSlash(view: EditorView): boolean {
  if (view.state.readOnly) return false;
  const sel = view.state.selection.main;
  if (sel.empty) return false;
  const cm = getCM(view);
  if (cm && !cm.state.vim?.insertMode) return false;
  view.dispatch({ effects: openDecorate.of({ from: sel.from }) });
  return true;
}

// A DOM handler is needed: in visual mode vim consumes plain keys before any CM keymap runs.
const decorateKeys = Prec.highest(
  EditorView.domEventHandlers({
    keydown(e, view) {
      if (!isDecorateOpen(view)) return false;
      if (e.altKey || e.metaKey) return false;
      if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "j")) { view.dispatch({ effects: moveDecorate.of(+1) }); e.preventDefault(); return true; }
      if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "k")) { view.dispatch({ effects: moveDecorate.of(-1) }); e.preventDefault(); return true; }
      if (e.ctrlKey) return false;
      if (e.key === "Enter") { chooseDecorate(view); e.preventDefault(); return true; }
      if (e.key === "Escape") { view.dispatch({ effects: closeDecorate.of(null) }); e.preventDefault(); return true; }
      const fmt = INLINE_FORMATS.find((f) => f.mnemonic === e.key);
      if (fmt) { applyDecorate(view, fmt); e.preventDefault(); return true; }
      return false;
    },
  }),
);

// Vim visual `\`. Matched by key code (IntlRo/IntlYen on JIS) because codemirror-vim mangles `¥`.
const backslashDecorate = Prec.highest(
  EditorView.domEventHandlers({
    keydown(e, view) {
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return false;
      if (e.code !== "Backslash" && e.code !== "IntlRo" && e.code !== "IntlYen") return false;
      if (!isVimVisual(view)) return false;
      const sel = view.state.selection.main;
      if (sel.empty) return false;
      view.dispatch({ effects: openDecorate.of({ from: sel.from }) });
      e.preventDefault();
      return true;
    },
  }),
);

// Vim visual mode is not part of EditorState, so it is mirrored into a StateField for the hint here
// and the toolbar bubble.
const setVimVisual = StateEffect.define<boolean>();
export const vimVisualField = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setVimVisual)) return e.value;
    return value;
  },
});
const vimVisualSync = EditorView.updateListener.of((u) => {
  const want = isVimVisual(u.view) && !u.view.state.selection.main.empty;
  if (u.view.state.field(vimVisualField) !== want) u.view.dispatch({ effects: setVimVisual.of(want) });
});

// Whether the selection was made with a pointer: a mouse drag also enters vim visual mode, but then
// the toolbar should show in place of the "\" hint. The last input wins.
export const pointerSelectionField = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    // From the transaction's user event: vim consumes keys before a keydown handler sees them.
    if (tr.isUserEvent("select.pointer")) return true;
    if (tr.selection) return false; // any other selection change, such as a motion or command
    return value;
  },
});

/** Vim visual mode entered from the keyboard, where the `\` hint is shown. */
export const vimKeyboardVisual = (state: EditorState): boolean =>
  state.field(vimVisualField, false) === true && state.field(pointerSelectionField, false) !== true;

// The "\" hint above a keyboard-made vim selection, in the toolbar's place.
const vimHintField = StateField.define<readonly Tooltip[]>({
  create: () => [],
  update(_value, tr) {
    const show = vimKeyboardVisual(tr.state) && tr.state.field(decorateField, false) == null;
    return show ? [contextHintTooltip(tr.state.selection.main.from, i18n.t("palette.vimHint"), "vim-decorate-hint")] : [];
  },
  provide: (f) => showTooltip.computeN([f], (state) => state.field(f)),
});

// The hidden file inputs live in the host container, which CM does not reconcile.
function imageInsert(upload: ImageUploader, container?: HTMLElement): Extension {
  let view: EditorView | null = null;
  const parent = container ?? document.body;
  // Separate inputs so the image filter does not apply to `/file`.
  const makeInput = (accept: string | null, testId: string): HTMLInputElement => {
    const input = document.createElement("input");
    input.type = "file";
    if (accept) input.accept = accept;
    input.style.display = "none";
    input.setAttribute("data-testid", testId);
    input.addEventListener("change", () => {
      const file = input.files?.[0];
      input.value = ""; // allow re-picking the same file
      if (!file || !view) return;
      view.focus(); // the native picker took focus
      // Same upload path as drag and paste.
      void uploadFiles(view, upload, [file]);
    });
    parent.appendChild(input);
    return input;
  };
  const imageInput = makeInput("image/*", "lp-image-input");
  const fileInput = makeInput(null, "lp-file-input");
  const lifecycle = ViewPlugin.define((v) => { view = v; return { destroy() { imageInput.remove(); fileInput.remove(); view = null; } }; });
  return [imageUploader.of({ image: () => imageInput.click(), file: () => fileInput.click() }), lifecycle];
}

export function slashPalette(opts: { uploadImage?: ImageUploader; container?: HTMLElement; openPageEmbedPicker?: PageEmbedPicker; openTemplateInsertPicker?: TemplateInsertPicker; openMemberMentionPicker?: MemberMentionPicker } = {}): Extension {
  // Order matters: vimHintField and the toolbar bubble read vimVisualField.
  const core = [dismissedField, paletteField, decorateField, vimVisualField, pointerSelectionField, vimHintField, paletteKeymap, decorateKeys, backslashDecorate, vimVisualSync];
  const ext = opts.uploadImage ? [...core, imageInsert(opts.uploadImage, opts.container)] : core;
  const withEmbed = opts.openPageEmbedPicker ? [...ext, pageEmbedPicker.of(opts.openPageEmbedPicker), pageLinkTrigger()] : ext;
  const withTemplates = opts.openTemplateInsertPicker ? [...withEmbed, templateInsertPicker.of(opts.openTemplateInsertPicker)] : withEmbed;
  return opts.openMemberMentionPicker ? [...withTemplates, memberMentionPicker.of(opts.openMemberMentionPicker), mentionTrigger()] : withTemplates;
}
