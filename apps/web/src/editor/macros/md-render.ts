import { parseFenceInfo, safeHref, walkMarkdown, walkInlineMarkdown, walkCellMarkdown, type MdSink, type MdOpenRole, type MdLeafRole, type MdRoleData, type MdInlineSource } from "@wikistead/macro-render";
import katex from "katex";
import { parseDirectiveOpen } from "./directive-parser";
import { findDirectiveMacro, findFenceMacro, isDiagramFence, type MacroContext, type MacroSource, type MacroTheme } from "./registry";
import { currentMacroTheme } from "./theme";
import { macroDisplayName, macroPlaceholderWithDetail, PLACEHOLDER_ATTR, macroFailed, macroPlaceholder } from "./placeholder";
import { renderWhenReady } from "./render-when-ready";
import { imageLoading, loadingBlock, recallSize, trackSize } from "../../ui/loading-block";
import { markFigure } from "./figure";
import { markTableFit } from "./table-fit";
import { createMacroSdk, declaredCapabilities, effectiveOf, withCallerCapabilities, currentCallerCapabilities } from "./macro-sdk";
import { highlightInto } from "./code-highlight";
import { codeLanguageName } from "./code-lang-names";
import i18n from "../../i18n";
import { copyText } from "../../ui/clipboard";
import { parseFrontmatterRange, parseFmTags, type FmTag } from "../live-preview/frontmatter";

// Tag chips for leading frontmatter. Author text: textContent only.
function buildFrontmatterChips(tags: FmTag[]): HTMLElement {
  const row = document.createElement("div");
  row.className = "cm-lp-frontmatter wks-prose-frontmatter";
  row.setAttribute("data-testid", "prose-frontmatter");
  for (const t of tags) {
    const chip = document.createElement("span");
    chip.className = "cm-lp-frontmatter-chip";
    chip.setAttribute("data-testid", `prose-fm-tag-${t.tag}`);
    chip.textContent = t.display;
    row.appendChild(chip);
  }
  if (tags.length === 0) row.style.display = "none"; // no tags: hide
  return row;
}

// Markdown to sanitized DOM. The walk is the shared visitor (@wikistead/macro-render). This is the
// sink. Security: elements are built from allowlisted roles, text goes through textContent, raw HTML
// stays literal, and hrefs go through safeHref.

// Max nesting of live macro widgets inside containers. Deeper directives render as plain content.
// A module counter is safe: rendering is synchronous.
const MAX_NESTED_DIRECTIVE_DEPTH = 2; // about 3 visual levels
let nestedDirectiveDepth = 0;

// Doc offset of the current `src` (null if not nested). Nested macro roots get
// `data-mac-pos = renderBase + node.from` for click mapping. Macros never see positions.
let renderBase: number | null = null;

// Opaque per-instance key derived from the anchor.
// (e.g. the open tab) by it without holding a document position.
const instanceKeys = new Map<number, string>();
export function instanceKeyFor(base: number | null | undefined): string | undefined {
  if (base == null) return undefined;
  let k = instanceKeys.get(base);
  if (!k) { k = `mi${instanceKeys.size}`; instanceKeys.set(base, k); }
  return k;
}

// The single macro dispatch, used by the CM widget and both nested sinks, so a macro renders the
// same everywhere. Post-processing stays at each call site. `onThrow`: sinks fall back to plain
// content, the widget lets it throw.
export interface MacroDispatch {
  theme: MacroTheme
  /** Doc offset of `body`, kept by the host. */
  baseOffset?: number | null
  /** Count against the nesting cap (directives do, fences don't). */
  countDepth?: boolean
  /** 'null': caller falls back; 'throw': rethrow. */
  onThrow?: "null" | "throw"
  /** Caller's capabilities. Omitted: the enclosing render's. `null` means document root. */
  caller?: ReadonlySet<string> | null
  /** Backs `sdk.hostSlot`. Without it there are no slots. */
  slotEnv?: { list?: ListHostSeam | null; embed?: EmbedHostSeam | null; editable?: boolean; label?: string | null; onMeasure?: () => void }
}

export function dispatchMacroRender(
  macro: { liveRender?: (body: MacroSource, ctx: MacroContext) => HTMLElement; capabilities?: readonly string[] },
  body: string,
  opts: MacroDispatch,
): HTMLElement | null {
  if (!macro.liveRender) return null;
  const src = body as MacroSource;

  // declared ∩ caller, fresh per dispatch. See macro-sdk.ts.
  const caller = opts.caller !== undefined ? opts.caller : currentCallerCapabilities();
  const sdk = createMacroSdk({
    declared: declaredCapabilities(macro),
    caller,
    theme: opts.theme,
    // The host adds the base to in-body offsets, so a macro can't name another block.
    baseOffset: opts.baseOffset ?? null,
    body,
    render: (src, absoluteOffset, effective) =>
      withCallerCapabilities(effective, () => renderMarkdownToDom(src, absoluteOffset)),
    instanceKey: instanceKeyFor(opts.baseOffset),
    // The host owns slot lifecycle. Parameters are plain values.
    hostSlot: (() => {
      const env = opts.slotEnv;
      const list = env?.list ?? activeListHost;
      const embed = env?.embed ?? activeEmbedHost;
      if ((!list && !embed) || staticRender) return undefined; // a hover card stays fetch-free
      return (params: import("./macro-sdk").HostSlotParams): HTMLElement | null => {
        if (params?.kind === "list" && (params.source === "tagged" || params.source === "children")) {
          if (!list) return null; // macro keeps its placeholder
          return mountHostList(params.source, params.query ?? "", {
            list, editable: env?.editable ?? false, label: env?.label ?? null, onMeasure: env?.onMeasure,
          });
        }
        if (params?.kind === "embed" && typeof params.url === "string") {
          if (!embed) return null;
          // No fetch needed. The holder keeps the placeholder's class/testid so selection behaves the same.
          const holder = document.createElement("div");
          holder.className = "cm-lp-macro cm-lp-embed-external";
          holder.setAttribute("data-testid", "macro-embed-external");
          holder.appendChild(embed.build(params.url));
          return holder;
        }
        throw new Error("hostSlot: unsupported request");
      };
    })(),
  });
  if (opts.countDepth) nestedDirectiveDepth++;
  try {
    // Make the effective set the caller during this render, so re-entries can't grant a deeper macro
    // more. The cast is for macros that declared capabilities without `theme`. Keep this a plain
    // property call on a local: the one-dispatch test counts call sites lexically.
    const target = macro as { liveRender: (b: MacroSource, ctx: MacroContext) => HTMLElement };
    return withCallerCapabilities(effectiveOf(sdk), () => target.liveRender(src, sdk as MacroContext));
  } catch (err) {
    if (opts.onThrow === "throw") throw err;
    return null; // a throwing macro must not break the render
  } finally {
    if (opts.countDepth) nestedDirectiveDepth--;
  }
}

// Static mode for hover cards: nothing is dispatched or fetched. Macros become chips, except Markdown
// containers and icon callouts, which show content. Nested bodies inherit it.
let staticRender = false;
const STATIC_PLAIN_DIRECTIVES = new Set(["columns", "tabs", "details"]);
function staticMacroChip(label: string): HTMLElement {
  const chip = document.createElement("span");
  chip.className = "cm-lp-md-macro-chip";
  chip.setAttribute("data-testid", "static-macro-chip");
  chip.innerHTML = ICON_DIAMOND; // trusted constant
  const text = document.createElement("span");
  text.textContent = label; // label only, never resolved content
  chip.appendChild(text);
  return chip;
}

// Code-fence header, shared by the editor widget and static render. Icons are constants, and title and
// language use textContent.
export const FENCE_COPY_ICON = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';
export const FENCE_CHECK_ICON = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
export const FENCE_SETTINGS_ICON = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';
// Constant SVGs (Lucide shapes) instead of font glyphs. Never interpolate user input.
export const ICON_CLOSE = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
export const ICON_PLUS = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14"/><path d="M12 5v14"/></svg>';
export const ICON_MINUS = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14"/></svg>';
export const ICON_FIT = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/></svg>';
export const ICON_DOWNLOAD = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/></svg>';
export const ICON_GRIP = '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true"><circle cx="9" cy="5" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="9" cy="19" r="1.6"/><circle cx="15" cy="5" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="15" cy="19" r="1.6"/></svg>';
export const ICON_FOOTNOTE_BACK = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg>';
export const ICON_EXPAND = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" x2="14" y1="3" y2="10"/><line x1="3" x2="10" y1="21" y2="14"/></svg>';
// Icons beside a label.
export const ICON_ATTACHMENT = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m16 6-8.414 8.586a2 2 0 0 0 2.829 2.829l8.414-8.586a4 4 0 1 0-5.657-5.657l-8.379 8.551a6 6 0 1 0 8.485 8.485l8.379-8.551"/></svg>';
export const ICON_CHEVRON_RIGHT = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>';
export const ICON_DIAMOND = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.7 10.3a2.41 2.41 0 0 0 0 3.41l7.59 7.59a2.41 2.41 0 0 0 3.41 0l7.59-7.59a2.41 2.41 0 0 0 0-3.41l-7.59-7.59a2.41 2.41 0 0 0-3.41 0Z"/></svg>';
export const ICON_CHEVRON_LEFT = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg>';
// AI trigger.
export const ICON_SPARKLES = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.017 2.814a1 1 0 0 1 1.966 0l1.051 5.558a2 2 0 0 0 1.594 1.594l5.558 1.051a1 1 0 0 1 0 1.966l-5.558 1.051a2 2 0 0 0-1.594 1.594l-1.051 5.558a1 1 0 0 1-1.966 0l-1.051-5.558a2 2 0 0 0-1.594-1.594l-5.558-1.051a1 1 0 0 1 0-1.966l5.558-1.051a2 2 0 0 0 1.594-1.594z"/><path d="M20 2v4"/><path d="M22 4h-4"/><circle cx="4" cy="20" r="2"/></svg>';
export function buildFenceHeader(args: { lang: string; title?: string; code: string; canCopy: boolean; onSettings?: () => void; settingsLabel?: string }): HTMLElement {
  const row = document.createElement("div");
  row.className = "cm-lp-code-header";
  row.contentEditable = "false";
  // Label: filename, else the language's display name.
  const label = args.title || codeLanguageName(args.lang);
  if (label) {
    const tab = document.createElement("span");
    tab.className = "cm-lp-code-tab";
    const l = document.createElement("span");
    l.className = args.title ? "cm-lp-code-title" : "cm-lp-code-lang";
    l.textContent = label;
    tab.appendChild(l);
    row.appendChild(tab);
  } else {
    // Nothing to name: corner controls only.
    row.classList.add("cm-lp-code-header-bare");
  }
  // Settings button, edit surface only. It is always rendered for keyboard users.
  if (args.onSettings) {
    const gear = document.createElement("button");
    gear.type = "button";
    gear.className = "cm-lp-code-settings-btn";
    gear.setAttribute("data-testid", "fence-settings-hint");
    gear.setAttribute("aria-label", args.settingsLabel ?? "Code settings");
    gear.dataset.tip = args.settingsLabel ?? "Code settings";
    gear.innerHTML = FENCE_SETTINGS_ICON;
    gear.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); }); // keep selection
    gear.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); args.onSettings!(); });
    row.appendChild(gear);
  }
  if (args.canCopy) {
    const copyLabel = i18n.t("macro.copyCode");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "cm-lp-code-copy";
    btn.setAttribute("aria-label", copyLabel);
    btn.dataset.tip = copyLabel;
    btn.innerHTML = FENCE_COPY_ICON;
    btn.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      void copyText(args.code).then((ok) => {
        if (!ok) return;
        const copied = i18n.t("macro.copiedCode");
        btn.classList.add("cm-lp-code-copied");
        btn.innerHTML = FENCE_CHECK_ICON;
        btn.setAttribute("aria-label", copied);
        btn.dataset.tip = copied;
        setTimeout(() => {
          btn.classList.remove("cm-lp-code-copied");
          btn.innerHTML = FENCE_COPY_ICON;
          btn.setAttribute("aria-label", copyLabel);
          btn.dataset.tip = copyLabel;
        }, 1400);
      });
    });
    row.appendChild(btn);
  }
  return row;
}

function tagMacro(el: HTMLElement, relFrom: number, name: string): void {
  if (renderBase == null) return; // untagged unless nested
  el.dataset.macPos = String(renderBase + relFrom);
  el.dataset.macName = name;
}

// True while the outermost render owns footnotes (`renderBase == null` is also true in a top-level
// container body). Nested bodies keep footnotes literal.
let footnoteDocActive = false;

// Shared with the server renderer.
export { safeHref };


// Host hooks for nested renders, installed around each render, so `:::tagged` / `:::children` in a
// container resolve as at top level. Without a host the macro keeps its placeholder.
export interface ListHostSeam {
  readonly fetch: (name: "tagged" | "children", body: string) => Promise<{ id: string; title: string; depth?: number }[] | null>;
  readonly navigate: (pageId: string) => void;
  readonly emptyLabel: string;
  readonly untitledLabel: string;
}
// Likewise for transclusion and diagrams.
export interface TranscludeHostSeam {
  readonly resolve: (refId: string) => Promise<string | null>;
  readonly deniedLabel: string;
}
// The host checks the URL against the tenant allowlist.
export interface EmbedHostSeam {
  readonly build: (url: string) => HTMLElement;
}
export interface DiagramHostSeam {
  // Bare Blob = success, `null` = degrade.
  readonly render: (lang: string, source: string) => Promise<Blob | { ok: true; blob: Blob } | { ok: false; reason?: string } | null>;
  readonly handles: (lang: string) => boolean;
}
let activeTranscludeHost: TranscludeHostSeam | null = null;
let activeDiagramHost: DiagramHostSeam | null = null;
let activeEmbedHost: EmbedHostSeam | null = null;
export function withEmbedHost<T>(host: EmbedHostSeam | null, fn: () => T): T {
  const prev = activeEmbedHost;
  activeEmbedHost = host;
  try { return fn(); } finally { activeEmbedHost = prev; }
}
export function withTranscludeHost<T>(host: TranscludeHostSeam | null, fn: () => T): T {
  const prev = activeTranscludeHost;
  activeTranscludeHost = host;
  try { return fn(); } finally { activeTranscludeHost = prev; }
}
export function withDiagramHost<T>(host: DiagramHostSeam | null, fn: () => T): T {
  const prev = activeDiagramHost;
  activeDiagramHost = host;
  try { return fn(); } finally { activeDiagramHost = prev; }
}
export const currentTranscludeHost = (): TranscludeHostSeam | null => activeTranscludeHost;
export const currentDiagramHost = (): DiagramHostSeam | null => activeDiagramHost;

// Attachment images need the authenticated app. Without a host the Markdown stays text. The server
// checks view per id.
export interface ImageHostSeam {
  readonly resolve: (id: string) => Promise<string | null>;
}
let activeImageHost: ImageHostSeam | null = null;
export function withImageHost<T>(host: ImageHostSeam | null, fn: () => T): T {
  const prev = activeImageHost;
  activeImageHost = host;
  try { return fn(); } finally { activeImageHost = prev; }
}

let activeListHost: ListHostSeam | null = null;
export function withListHost<T>(host: ListHostSeam | null, fn: () => T): T {
  const prev = activeListHost;
  activeListHost = host;
  try { return fn(); } finally { activeListHost = prev; }
}

// Page list for `:::tagged` / `:::children`. Empty results keep a one-line placeholder on the edit
// surface (a zero-height atom can't be clicked) and collapse on read surfaces.
export interface HostListEnv {
  readonly list: ListHostSeam;
  /** Edit surface: keep a placeholder when empty. */
  readonly editable?: boolean;
  readonly label?: string | null;
  /** Called after the result changes height. */
  readonly onMeasure?: () => void;
}

export function mountHostList(source: "tagged" | "children", query: string, env: HostListEnv): HTMLElement {
  const holder = document.createElement("div");
  holder.className = "cm-lp-macro cm-lp-query-placeholder";
  holder.setAttribute("data-testid", `macro-${source}-slot`);
  const sizeKey = `${source}:${query}`;
  // The raw body goes to the server. Anything unresolvable is an empty result, and `null` is a request
  // that failed.
  renderWhenReady(holder, {
    macro: source,
    key: sizeKey,
    load: () => env.list.fetch(source, query).then((items) => {
      if (items === null) throw new Error("page list failed");
      return items;
    }),
    draw: (items) => {
      holder.classList.remove("cm-lp-query-placeholder");
      holder.replaceChildren();
      if (items.length > 0) {
        holder.appendChild(buildLinkList(items, env.label ?? null, env.list, source));
      } else if (env.editable) {
        const ph = document.createElement("div");
        ph.className = "cm-lp-backlinks-empty";
        ph.setAttribute("data-testid", `macro-${source}-empty`);
        ph.textContent = macroPlaceholderWithDetail(source, env.list.emptyLabel);
        ph.setAttribute(PLACEHOLDER_ATTR, "empty-edit");
        holder.appendChild(ph);
      } else {
        holder.style.display = "none"; // read surface
      }
      env.onMeasure?.();
    },
  });
  trackSize(holder, sizeKey);
  return holder;
}

// `depth` nests entries. Titles use textContent, and the destination re-checks view access.
export function buildLinkList(
  items: { id: string; title: string; depth?: number }[],
  label: string | null,
  src: { navigate: (id: string) => void; untitledLabel: string },
  variant: "tagged" | "children",
): HTMLElement {
  const box = document.createElement("div");
  box.className = "cm-lp-backlinks";
  box.setAttribute("data-testid", `macro-${variant}`);
  if (label) {
    const h = document.createElement("div");
    h.className = "cm-lp-backlinks-label";
    h.textContent = label;
    box.appendChild(h);
  }
  const rootUl = document.createElement("ul");
  rootUl.className = "cm-lp-backlinks-list";
  const stack: HTMLUListElement[] = [rootUl];
  for (const it of items) {
    const depth = Math.max(0, it.depth ?? 0);
    while (stack.length - 1 > depth) stack.pop();
    while (stack.length - 1 < depth) {
      const parentLi = stack[stack.length - 1]!.lastElementChild;
      if (!(parentLi instanceof HTMLLIElement)) break; // no parent item
      const sub = document.createElement("ul");
      sub.className = "cm-lp-backlinks-list cm-lp-backlinks-sub";
      parentLi.appendChild(sub);
      stack.push(sub);
    }
    const li = document.createElement("li");
    const a = document.createElement("a");
    a.className = "cm-lp-backlinks-item";
    a.setAttribute("data-testid", `macro-${variant}-item-${it.id}`);
    a.href = `/p/${it.id}`;
    a.textContent = it.title || src.untitledLabel;
    a.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
    a.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); src.navigate(it.id); });
    li.appendChild(a);
    stack[stack.length - 1]!.appendChild(li);
  }
  box.appendChild(rootUl);
  return box;
}

// Told about each inline element drawn, with the source it came from.
export type OnInline = (el: HTMLElement, source: MdInlineSource, role: MdOpenRole | MdLeafRole | "attachmentImage", data?: MdRoleData) => void;

// Visitor roles to allowlisted DOM. Hrefs and attachments are already handled by the visitor.
class DomSink implements MdSink {
  private stack: Node[];
  // Set when a registered macro produced the element. `stamp` reads it.
  private drewMacro = false;
  constructor(root: Node, private readonly onInline?: OnInline, private readonly keepEscapes = false) { this.stack = [root]; }
  private top(): Node { return this.stack[this.stack.length - 1]!; }
  private push(el: HTMLElement): void { this.top().appendChild(el); this.stack.push(el); }

  open(role: MdOpenRole, data?: MdRoleData): void {
    this.drawOpen(role, data);
    if (data?.source) this.onInline?.(this.top() as HTMLElement, data.source, role, data);
  }

  private drawOpen(role: MdOpenRole, data?: MdRoleData): void {
    switch (role) {
      case "table": {
        // Scroll box for wide tables. close("table") pops both.
        const box = document.createElement("div");
        box.className = "cm-lp-table-scroll";
        this.push(box);
        const t = document.createElement("table");
        t.className = "cm-lp-md-table";
        this.push(t);
        return;
      }
      case "link": {
        const href = data?.href ?? null;
        const el = document.createElement(href ? "a" : "span");
        // Restores the link style Tailwind preflight resets.
        if (href) { (el as HTMLAnchorElement).href = href; (el as HTMLAnchorElement).rel = "noopener noreferrer nofollow"; el.className = "cm-lp-link"; }
        this.push(el);
        return;
      }
      case "attachmentRef": {
        // Attachment links become a chip.
        const chip = document.createElement("span");
        chip.className = "wks-attachment-ref";
        chip.setAttribute("data-testid", "attachment-ref");
        this.push(chip);
        return;
      }
      case "mention": {
        // No href: `/members/<id>` is member-only.
        const chip = document.createElement("span");
        chip.className = "mention cm-lp-mention";
        chip.setAttribute("data-testid", "mention-chip");
        this.push(chip);
        return;
      }
      case "footnoteSection": {
        const s = document.createElement("section");
        s.className = "cm-lp-footnotes";
        s.setAttribute("data-testid", "footnotes");
        this.push(s);
        return;
      }
      case "footnoteList": { const ol = document.createElement("ol"); ol.className = "cm-lp-footnotes-list"; this.push(ol); return; }
      case "footnoteItem": {
        const li = document.createElement("li");
        li.className = data?.unreferenced ? "cm-lp-footnote-item cm-lp-footnote-unref" : "cm-lp-footnote-item";
        if (data?.n != null) li.id = `fn-${data.n}`;
        this.push(li);
        return;
      }
      default: this.push(document.createElement(role)); // plain block and inline tags
    }
  }

  close(role: MdOpenRole): void {
    const closed = this.stack.pop();
    if (role === "table") markTableFit(closed as HTMLTableElement); // needs every cell's text
    if (role === "table") this.stack.pop(); // and its scroll box
  }

  // `data-wks-el`: drawn by a registered macro. Fallback output gets `data-wks-el-fallback`, so an
  // unwired macro doesn't look rendered. An existing name is kept.
  stamp(el: { kind: "fence" | "directive"; name: string | null }): void {
    if (!el.name) return;
    const last = (this.top() as Element).lastElementChild;
    if (!last || last.hasAttribute("data-wks-el") || last.hasAttribute("data-wks-el-fallback")) return;
    last.setAttribute(this.drewMacro ? "data-wks-el" : "data-wks-el-fallback", el.name);
  }

  // A cell being typed into keeps the backslash, because its text is read back as source.
  escape(char: string, raw: string): void { this.text(this.keepEscapes ? raw : char); }

  text(s: string): void { this.top().appendChild(document.createTextNode(s)); }

  // Only when a host can resolve the id. Otherwise the text stays.
  attachmentImage(args: { id: string; alt: string; source: MdInlineSource }): boolean {
    const host = activeImageHost;
    if (!host || staticRender) return false;
    const img = document.createElement("img");
    img.className = "cm-lp-image";
    img.alt = args.alt;
    img.setAttribute("data-testid", "macro-image");
    this.top().appendChild(img);
    this.onInline?.(img, args.source, "attachmentImage");
    const name = i18n.t("palette.image");
    const load = () => { void host.resolve(args.id).then((url) => { if (url) img.src = url; else loading.failed(); }, () => loading.failed()); };
    const loading = imageLoading(img, {
      key: `img:${args.id}`,
      label: macroPlaceholder(name, "loading"),
      sibling: true,
      failure: { sentence: macroPlaceholder(name, "unreachable"), retry: { label: i18n.t("common.loadRetry"), run: load } },
    });
    img.addEventListener("error", () => loading.failed());
    load();
    return true;
  }

  leaf(role: MdLeafRole, data?: MdRoleData): void {
    this.drawLeaf(role, data);
    if (data?.source) this.onInline?.(this.top().lastChild as HTMLElement, data.source, role, data);
  }

  private drawLeaf(role: MdLeafRole, data?: MdRoleData): void {
    switch (role) {
      // Same KaTeX config as the editor. trust:false disables \href and similar.
      case "math": {
        const el = document.createElement(data?.display ? "div" : "span");
        el.className = data?.display ? "cm-lp-math cm-lp-math-block" : "cm-lp-math cm-lp-math-inline";
        try {
          katex.render(data?.tex ?? "", el, { displayMode: !!data?.display, throwOnError: false, trust: false, strict: "warn" });
        } catch {
          el.textContent = data?.tex ?? ""; // fall back to TeX
        }
        this.top().appendChild(el);
        return;
      }
      // Read-only checkbox.
      case "taskMarker": {
        const box = document.createElement("input");
        box.type = "checkbox";
        box.disabled = true;
        // Set the attribute too: export and print serialize innerHTML.
        box.checked = !!data?.checked;
        if (data?.checked) box.setAttribute("checked", "");
        box.className = "cm-lp-task-checkbox";
        this.top().appendChild(box);
        return;
      }
      case "hr": this.top().appendChild(document.createElement("hr")); return;
      case "br": this.top().appendChild(document.createElement("br")); return;
      case "inlineCode": { const el = document.createElement("code"); el.textContent = data?.text ?? ""; this.top().appendChild(el); return; }
      case "literalBlock": { const p = document.createElement("p"); p.textContent = data?.text ?? ""; this.top().appendChild(p); return; }
      case "footnoteRef": {
        // Undefined or nested references are a muted `?`.
        const sup = document.createElement("sup");
        sup.className = "cm-lp-footnote-ref";
        if (data?.n != null) {
          sup.id = `fnref-${data.n}`;
          const a = document.createElement("a");
          a.href = `#fn-${data.n}`;
          a.textContent = String(data.n);
          sup.appendChild(a);
        } else {
          sup.classList.add("cm-lp-footnote-undef");
          sup.textContent = "?";
        }
        this.top().appendChild(sup);
        return;
      }
      case "footnoteBack": {
        const back = document.createElement("a"); // back to the first reference
        back.href = `#fnref-${data?.n}`;
        back.className = "cm-lp-footnote-back";
        back.innerHTML = ICON_FOOTNOTE_BACK; // trusted constant
        this.top().appendChild(back);
        return;
      }
    }
  }

  blockGap(): void { /* DOM blocks need none */ }

  fence(args: { blockName: "FencedCode" | "CodeBlock"; info: string | null; body: string; nodeFrom: number }): void {
    const into = this.top();
    const body = args.body;
    // A plain code card counts as drawn (below).
    this.drewMacro = false;
    let fenceMeta: { lang: string; title?: string; showLineNumbers?: boolean; highlight?: readonly (readonly [number, number])[] } = { lang: "" }; // for the plain header below
    if (args.blockName === "FencedCode") {
      const fence = args.info != null ? parseFenceInfo(args.info) : null;
      const lang = fence ? fence.lang : null;
      if (fence) fenceMeta = { lang: fence.lang, title: fence.title, showLineNumbers: fence.showLineNumbers, highlight: fence.highlight };
      const macro = lang ? findFenceMacro(lang) : undefined;
      // Static mode: chip instead of a diagram.
      if (staticRender && macro?.liveRender) { this.drewMacro = true; into.appendChild(staticMacroChip(lang!)); return; }
      // Unknown language or a throwing macro gets the plain card.
      if (macro?.liveRender) {
        // Count depth so a Markdown-rendering fence macro can't recurse forever.
        if (nestedDirectiveDepth >= MAX_NESTED_DIRECTIVE_DEPTH) {
          this.drewMacro = true;
          into.appendChild(staticMacroChip(lang!));
          return;
        }
        const el = dispatchMacroRender(macro, body, { theme: currentMacroTheme(), countDepth: true });
        if (el) {
          tagMacro(el, args.nodeFrom, lang!);
          // Host-rendered diagrams replace their source card, as at top level.
          const diagramHost = activeDiagramHost;
          if (diagramHost && lang && diagramHost.handles(lang) && !staticRender) {
            const sizeKey = `${lang}:${body.trim()}`;
            trackSize(el, sizeKey);
            // A failed request leaves the source and offers to try again.
            const attempt = () => {
              const pending = loadingBlock({ shape: "diagram", label: macroPlaceholder(lang, "loading"), height: recallSize(sizeKey)?.height });
              el.appendChild(pending);
              const failed = () => { pending.remove(); el.appendChild(macroFailed(lang, attempt)); };
              void diagramHost.render(lang, body).then((res) => {
                const blob = res instanceof Blob ? res : res && "ok" in res && res.ok ? res.blob : null;
                if (!blob) {
                  if (res && "reason" in res && res.reason === "unavailable") failed();
                  else pending.remove();
                  return;
                }
                pending.remove();
                const img = document.createElement("img");
                img.src = URL.createObjectURL(blob);
                img.alt = "";
                img.setAttribute("data-testid", "macro-diagram-nested");
                img.className = "cm-lp-macro-diagram";
                // Keep the host's edit button.
                el.replaceChildren(img, ...Array.from(el.children).filter((c) => c.classList.contains("cm-lp-macro-edit")));
                if (macro) markFigure(el, { name: () => macroDisplayName(macro) });
              }, failed);
            };
            attempt();
          }
          // Diagrams are centred by default.
          if (isDiagramFence(lang!)) el.classList.add(`cm-lp-align-${fence!.align ?? "center"}`);
          this.drewMacro = true;
          into.appendChild(el);
          return;
        }
 // a throwing macro falls through
      }
    }
    // Plain code card, as in the editor.
    this.drewMacro = !(fenceMeta.lang && findFenceMacro(fenceMeta.lang));
    const card = document.createElement("div");
    card.className = "cm-lp-fence-card";
    card.appendChild(buildFenceHeader({ lang: fenceMeta.lang, title: fenceMeta.title, code: body, canCopy: true }));
    const pre = document.createElement("pre");
    // Line numbers and highlights need per-line elements. Otherwise a single <code> is used.
    const wantsChrome = !!(fenceMeta.showLineNumbers || (fenceMeta.highlight && fenceMeta.highlight.length));
    if (wantsChrome) {
      pre.className = "cm-lp-code-lines"; // rows carry the inset
      const hl = new Set<number>();
      for (const [from, to] of fenceMeta.highlight ?? []) for (let n = from; n <= to; n++) hl.add(n);
      body.split("\n").forEach((text, i) => {
        const lineNo = i + 1;
        const line = document.createElement("div");
        line.className = "cm-lp-code-line";
        if (fenceMeta.showLineNumbers) { line.classList.add("cm-lp-code-numbered"); line.setAttribute("data-linenum", String(lineNo)) }
        if (hl.has(lineNo)) line.classList.add("cm-lp-code-hl");
        const codeLine = document.createElement("code");
        codeLine.textContent = text || "\u200b"; // blank lines keep height
        line.appendChild(codeLine);
        pre.appendChild(line);
        if (!staticRender && text) highlightInto(codeLine, text, fenceMeta.lang);
      });
      card.appendChild(pre); into.appendChild(card);
      return;
    }
    const code = document.createElement("code");
    code.textContent = body;
    pre.appendChild(code); card.appendChild(pre); into.appendChild(card);
    // Highlight once the grammar loads. Static mode doesn't load grammars.
    if (!staticRender) highlightInto(code, body, fenceMeta.lang);
  }

  directive(args: { name: string | null; label: string | null; attrs: Record<string, string> | null; full: string; body: string; nodeFrom: number; resolved: boolean; walkChildren: () => void }): void {
    const into = this.top();
    const { full, body } = args;
    this.drewMacro = false; // see `stamp`
    const nl = full.indexOf("\n");
    const parsed = args.name != null ? { name: args.name, label: args.label } : parseDirectiveOpen(nl === -1 ? full : full.slice(0, nl));
    const macro = parsed ? findDirectiveMacro(parsed.name) : undefined;
    // At the cap, render the generic box.
    const atDepthCap = nestedDirectiveDepth >= MAX_NESTED_DIRECTIVE_DEPTH;
    // Body offset (after the ::: line).
    const nestedBodyBase = renderBase != null ? renderBase + args.nodeFrom + (nl === -1 ? full.length : nl) + 1 : null;
    // Nested `:::embed-page` uses the transclude host. The server re-checks access, and a denial doesn't
    // reveal whether the page exists.
    if (parsed?.name === "embed-page" && activeTranscludeHost && !staticRender && body.trim() !== "") {
      const host = activeTranscludeHost;
      const holder = document.createElement("div");
      holder.className = "cm-lp-macro";
      holder.setAttribute("data-testid", "macro-embed-page-nested");
      this.drewMacro = true;
      into.appendChild(holder);
      const sizeKey = `embed-page:${body.trim()}`;
      renderWhenReady(holder, {
        macro: "embed-page",
        key: sizeKey,
        load: () => host.resolve(body.trim()),
        draw: (content) => {
          holder.replaceChildren();
          if (content == null) {
            const ph = document.createElement("div");
            ph.className = "cm-lp-embed-page-denied";
            ph.setAttribute("data-testid", "macro-embed-page-denied");
            ph.textContent = host.deniedLabel; // denied, cycle and missing look alike
            ph.setAttribute(PLACEHOLDER_ATTR, "hidden");
            holder.appendChild(ph);
          } else {
            appendMarkdownInto(holder, content);
          }
        },
      });
      trackSize(holder, sizeKey);
      return;
    }
    // Static mode: chip, except containers whose body should show.
    if (staticRender && macro?.liveRender && !STATIC_PLAIN_DIRECTIVES.has(parsed!.name)) {
      this.drewMacro = true;
      into.appendChild(staticMacroChip(parsed!.name));
      return;
    }
    if (!atDepthCap && !staticRender && macro?.liveRender) {
      // A throwing macro falls through to the generic box.
      const el = dispatchMacroRender(macro, body, { theme: currentMacroTheme(), baseOffset: nestedBodyBase, countDepth: true });
      if (el) {
        tagMacro(el, args.nodeFrom, parsed!.name);
        // `:::table{align=…}` maps to a fixed class (never concatenated) on a wrapper.
        const align = parsed!.name === "table" ? args.attrs?.align : undefined;
        const alignClass = align === "left" ? "cm-lp-align-left" : align === "right" ? "cm-lp-align-right" : align === "center" ? "cm-lp-align-center" : null;
        this.drewMacro = true;
        if (alignClass) {
          const alignWrap = document.createElement("div");
          alignWrap.className = alignClass;
          alignWrap.appendChild(el);
          into.appendChild(alignWrap);
          return;
        }
        into.appendChild(el);
        return;
      }
    }
    // Container directives render as a panel or <details> (matching the server). No `macro.icon` needed;
    // icon-less ones get theirs from CSS.
    if (!atDepthCap && macro?.containerClass) {
      nestedDirectiveDepth++;
      try {
        const el = macro.collapsible
          ? renderDisclosure(parsed?.label ?? "", body, nestedBodyBase ?? undefined)
          : renderCalloutPanel(macro.containerClass, macro.icon ?? "", parsed?.label ?? "", body, nestedBodyBase ?? undefined);
        tagMacro(el, args.nodeFrom, parsed!.name); // outer src coordinates
        this.drewMacro = true;
        into.appendChild(el);
      } finally { nestedDirectiveDepth--; }
      return;
    }
    // Generic fallback. Resolved directives re-render the body, since the node's children may be
    // truncated.
    const el = document.createElement("div"); el.className = "cm-lp-md-directive";
    if (args.resolved) {
      appendMarkdownInto(el, body, nestedBodyBase ?? undefined);
    } else {
      el.classList.add("wks-prose"); // same tag vocabulary
      this.stack.push(el);
      try { args.walkChildren(); } finally { this.stack.pop(); }
    }
    into.appendChild(el);
  }
}

// For Markdown containers only. Never use it on `.cm-content`.
export function appendMarkdownInto(el: HTMLElement, src: string, baseOffset?: number, opts?: { staticMacros?: boolean }): void {
  el.classList.add("wks-prose");
  el.appendChild(renderMarkdownToDom(src, baseOffset, opts));
}

// Markdown to sanitized DOM (no innerHTML). `baseOffset`: doc offset of `src`, for `data-mac-pos`.
export function renderMarkdownToDom(src: string, baseOffset?: number, opts?: { staticMacros?: boolean }): DocumentFragment {
  const prevBase = renderBase;
  const prevDocActive = footnoteDocActive;
  const prevStatic = staticRender;
  // Opt-in. Nested renders inherit the mode.
  if (opts?.staticMacros) staticRender = true;
  renderBase = baseOffset ?? null;
  // Root frontmatter renders as tag chips.
  let fmChips: HTMLElement | null = null;
  if (renderBase == null) {
    const fm = parseFrontmatterRange(src);
    if (fm) {
      fmChips = buildFrontmatterChips(parseFmTags(fm.inner));
      src = src.slice(fm.to).replace(/^\n/, "");
    }
  }
  try {
    const frag = document.createDocumentFragment();
    // Only the outermost render does footnotes.
    const collect = renderBase == null && !footnoteDocActive;
    if (collect) footnoteDocActive = true;
    if (fmChips) frag.appendChild(fmChips);
    walkMarkdown(src, new DomSink(frag), { topLevel: collect });
    return frag;
  } finally { renderBase = prevBase; footnoteDocActive = prevDocActive; staticRender = prevStatic; }
}

// One line of inline Markdown to sanitized DOM.
export function renderInlineMarkdownToDom(text: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  const rendered = walkInlineMarkdown(text, new DomSink(frag));
  if (!rendered && text) frag.appendChild(document.createTextNode(text)); // no paragraph: literal text
  return frag;
}

// The text of a table cell to sanitized DOM.
export function renderCellMarkdownToDom(text: string, onInline?: OnInline, keepEscapes = false): DocumentFragment {
  const frag = document.createDocumentFragment();
  walkCellMarkdown(text, new DomSink(frag, onInline, keepEscapes));
  return frag;
}

// `:::details` as native <details>, matching the server. It works without script and in print.
export function renderDisclosure(label: string, body: string, baseOffset?: number): HTMLElement {
  const el = document.createElement("details");
  el.className = "cm-lp-details-disclosure";
  const summary = document.createElement("summary");
  summary.textContent = label.trim() || "Details";
  el.appendChild(summary);
  const bodyEl = document.createElement("div");
  appendMarkdownInto(bodyEl, body, baseOffset);
  el.appendChild(bodyEl);
  return el;
}

// Callout panel shared by the widget and nested renders.
export function renderCalloutPanel(containerClass: string, icon: string, label: string, body: string, baseOffset?: number): HTMLElement {
  const wrap = document.createElement("div");
  // cm-lp-atom-box: presence boxes measure the panel itself.
  wrap.className = `${containerClass} cm-lp-callout-panel cm-lp-atom-box`;
  wrap.setAttribute("data-testid", "callout-panel");
  const ic = document.createElement("span");
  ic.className = "cm-lp-callout-panel-icon";
  ic.setAttribute("data-icon", icon);
  wrap.appendChild(ic);
  const main = document.createElement("div");
  main.className = "cm-lp-callout-panel-main";
  if (label) {
    const title = document.createElement("div");
    title.className = "cm-lp-callout-panel-title";
    title.setAttribute("data-label", label);
    title.textContent = label;
    main.appendChild(title);
  }
  const bodyEl = document.createElement("div");
  bodyEl.className = "cm-lp-callout-panel-body";
  appendMarkdownInto(bodyEl, body, baseOffset);
  main.appendChild(bodyEl);
  wrap.appendChild(main);
  return wrap;
}
