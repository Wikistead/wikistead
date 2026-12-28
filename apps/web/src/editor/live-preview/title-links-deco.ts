import { Facet, StateEffect, StateField, Prec, type EditorState, type Extension, type Range } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate, hoverTooltip, showTooltip, closeHoverTooltips, type Tooltip } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { matchTitleLinks, type TitleEntry, type MatchOpts } from "./title-links";
import { appendMarkdownInto } from "../macros/md-render";
import { collectInternalLinks } from "./dead-links";
import { createExcerptCache, type ExcerptCache, type ExcerptFetcher, type LinkExcerpt } from "./link-preview-cache";
import { treeChanged } from "./tree-changed";

// Links body text that matches a page title. Display-only. No authorization here: the host supplies
// titles the viewer can see, and the server re-checks on follow and excerpt fetch.

export interface TitleLinkSource {
  // Pages the viewer can see. The host dispatches titleLinksRefresh after changes.
  readonly dict: readonly TitleEntry[];
  readonly navigate: (pageId: string) => void;
  // Hover-card excerpt. The server re-checks access. Null gives an empty card body, and without it there is no card.
  readonly excerpt?: ExcerptFetcher;
  readonly opts?: MatchOpts;
}

// Excerpt fetcher for hover previews, including guests, who see hand-written `/p/<id>` links. The
// server answers 404 for denied and missing alike, which shows no card.
export interface LinkPreviewSource {
  readonly excerpt: ExcerptFetcher;
}
export const linkPreviewSource = Facet.define<LinkPreviewSource | null, LinkPreviewSource | null>({
  combine: (v) => (v.length ? v[v.length - 1]! : null),
});

// Without a source the plugin does nothing.
export const titleLinkSource = Facet.define<TitleLinkSource | null, TitleLinkSource | null>({
  combine: (v) => (v.length ? v[v.length - 1]! : null),
});

// So links to pages the viewer lost access to disappear without waiting for a doc change.
export const titleLinksRefresh = StateEffect.define<null>();

const titleLinkMark = (pageId: string) =>
  Decoration.mark({ class: "cm-lp-title-link", attributes: { "data-title-link": pageId } });

// Explicit links and images. Auto links overlapping them are dropped.
function collectLinkRanges(view: EditorView, from: number, to: number): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  syntaxTree(view.state).iterate({
    from, to,
    enter: (node) => { if (node.name === "Link" || node.name === "Image") out.push({ from: node.from, to: node.to }); },
  });
  return out;
}

// Visible ranges only.
function buildTitleLinks(view: EditorView): DecorationSet {
  const src = view.state.facet(titleLinkSource);
  if (!src || src.dict.length === 0) return Decoration.none;
  const ranges: Range<Decoration>[] = [];
  for (const { from, to } of view.visibleRanges) {
    const text = view.state.sliceDoc(from, to);
    const links = collectLinkRanges(view, from, to);
    for (const m of matchTitleLinks(text, src.dict, src.opts)) {
      const mFrom = from + m.from, mTo = from + m.to;
      if (links.some((l) => mFrom < l.to && mTo > l.from)) continue;
      ranges.push(titleLinkMark(m.pageId).range(mFrom, mTo));
    }
  }
  return Decoration.set(ranges, true);
}

// Module scope so the hover tooltip reads the rendered ranges.
const titleLinkPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildTitleLinks(view);
    }
    update(u: ViewUpdate) {
      const srcChanged = u.startState.facet(titleLinkSource) !== u.state.facet(titleLinkSource);
      const refreshed = u.transactions.some((tr) => tr.effects.some((e) => e.is(titleLinksRefresh)));
      if (u.docChanged || u.viewportChanged || treeChanged(u) || srcChanged || refreshed) this.decorations = buildTitleLinks(u.view);
    }
  },
  {
    decorations: (v) => v.decorations,
    eventHandlers: {
      mousedown(e, view) {
        const t = e.target as HTMLElement | null;
        const el = t?.closest?.(".cm-lp-title-link") as HTMLElement | null;
        if (!el) return false;
        const pageId = el.getAttribute("data-title-link");
        const src = view.state.facet(titleLinkSource);
        if (!pageId || !src) return false;
        e.preventDefault();
        src.navigate(pageId);
        return true;
      },
    },
  },
);

export function titleLinkDecorations(): Extension {
  return titleLinkPlugin;
}

// Hover card, in CM's tooltip layer since other injected DOM is reconciled away.
const titleLinkCardTheme = EditorView.baseTheme({
  // The card draws its own surface, so hide the tooltip wrapper's chrome.
  ".cm-tooltip:has(.cm-lp-title-link-card)": { background: "transparent", border: "0" },
  ".cm-lp-title-link-card": {
    maxWidth: "24rem",
    padding: "0.6em 0.75em",
    fontSize: "0.85em",
    lineHeight: "1.45",
    background: "var(--popover, var(--panel, #1b1d21))",
    color: "var(--fg)",
    border: "1px solid var(--border, #33363b)",
    borderRadius: "var(--radius-md, 8px)",
    boxShadow: "var(--shadow-md, 0 8px 24px rgba(0,0,0,0.28))",
    // Fade and rise, no scale (it wobbles on sub-pixels).
    animation: "cmLpCardIn 120ms cubic-bezier(0.2,0,0,1)",
  },
  "@keyframes cmLpCardIn": {
    from: { opacity: "0", transform: "translateY(3px)" },
    to: { opacity: "1", transform: "none" },
  },
  ".cm-lp-title-link-card-title": { fontWeight: "700", marginBottom: "0.3em" },
  ".cm-lp-title-link-card-space": { fontSize: "0.85em", color: "var(--fg-dim, #888)", marginBottom: "0.15em" },
  // Clamp the excerpt to a few lines.
  ".cm-lp-title-link-card-body": {
    color: "var(--fg-dim, #888)",
    maxHeight: "9em",
    overflow: "hidden",
    overflowWrap: "anywhere",
  },
  // Prose comes from `.wks-prose`, so only tighten margins and flatten headings.
  ".cm-lp-title-link-card-body :is(h1,h2,h3,h4,h5,h6,p,ul,ol,pre)": { margin: "0.15em 0" },
  ".cm-lp-title-link-card-body :is(h1,h2,h3,h4,h5,h6)": { fontSize: "1em", fontWeight: "700", color: "var(--fg)" },
});

// Rest time before the card opens, so sweeping the pointer opens nothing.
export const LINK_PREVIEW_DELAY_MS = 400;

interface PreviewTarget { from: number; to: number; pageId: string }

// Auto title link or hand-written `/p/<id>` link at `pos`. External and attachment links have none.
function previewTargetAt(view: EditorView, pos: number): PreviewTarget | null {
  let found: PreviewTarget | null = null;
  view.plugin(titleLinkPlugin)?.decorations.between(pos, pos, (from, to, deco) => {
    const id = (deco.spec as { attributes?: Record<string, string> }).attributes?.["data-title-link"];
    if (id) { found = { from, to, pageId: id }; return false; }
  });
  if (found) return found;
  const hit = collectInternalLinks(view.state, [{ from: pos, to: pos }]).find((l) => l.from <= pos && pos <= l.to);
  return hit ? { from: hit.from, to: hit.to, pageId: hit.id } : null;
}

function excerptFetcher(state: EditorState): ExcerptFetcher | null {
  return state.facet(linkPreviewSource)?.excerpt ?? state.facet(titleLinkSource)?.excerpt ?? null;
}

// Space, title and excerpt, built without innerHTML; null when empty.
function cardTooltip(target: PreviewTarget, resolved: LinkExcerpt | null, fallbackTitle: string): Tooltip | null {
  const titleText = resolved?.title ?? fallbackTitle;
  if (!titleText) return null;
  const excerptMd = resolved?.excerpt;
  const space = resolved?.space;
  return {
    pos: target.from,
    end: target.to,
    above: true,
    create: () => {
      const dom = document.createElement("div");
      dom.className = "cm-lp-title-link-card";
      dom.setAttribute("data-testid", "title-link-card");
      dom.setAttribute("role", "tooltip");
      if (space) {
        const sp = document.createElement("div");
        sp.className = "cm-lp-title-link-card-space";
        sp.setAttribute("data-testid", "link-card-space");
        sp.textContent = space;
        dom.append(sp);
      }
      const title = document.createElement("div");
      title.className = "cm-lp-title-link-card-title";
      title.textContent = titleText;
      if (resolved?.icon) {
        const ic = document.createElement("span");
        ic.setAttribute("aria-hidden", "true");
        ic.setAttribute("data-testid", "title-link-card-icon");
        ic.style.marginInlineEnd = "0.25em";
        ic.textContent = resolved.icon;
        title.prepend(ic);
      }
      const body = document.createElement("div");
      body.className = "cm-lp-title-link-card-body";
      // Macros render as chips and fetch nothing.
      if (excerptMd) appendMarkdownInto(body, excerptMd, undefined, { staticMacros: true });
      dom.append(title, body);
      return { dom };
    },
  };
}

// The caret resting on a link opens the card. A StateField so it updates in the same transaction that
// moves the selection.
const setFocusCard = StateEffect.define<{ target: PreviewTarget; tooltip: Tooltip } | null>();
const focusCardField = StateField.define<{ target: PreviewTarget; tooltip: Tooltip } | null>({
  create: () => null,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setFocusCard)) return e.value;
    if (!v) return v;
    if (tr.docChanged) return null; // typing closes it
    const head = tr.state.selection.main;
    if (!head.empty || head.head < v.target.from || head.head > v.target.to) return null;
    return v;
  },
  provide: (f) => showTooltip.compute([f], (s) => s.field(f)?.tooltip ?? null),
});

export function titleLinkHover(): Extension {
  // One cache per fetcher.
  const caches = new WeakMap<ExcerptFetcher, ExcerptCache>();
  const cacheFor = (f: ExcerptFetcher): ExcerptCache => {
    let c = caches.get(f);
    if (!c) { c = createExcerptCache(f); caches.set(f, c); }
    return c;
  };
  const resolveCard = async (view: EditorView, target: PreviewTarget): Promise<Tooltip | null> => {
    const fetcher = excerptFetcher(view.state);
    if (!fetcher) return null;
    // Resolve first so the card mounts at its final size.
    const resolved = await cacheFor(fetcher).get(target.pageId);
    const entry = view.state.facet(titleLinkSource)?.dict.find((d) => d.pageId === target.pageId);
    return cardTooltip(target, resolved, entry?.title ?? "");
  };

  const focusCardPlugin = ViewPlugin.fromClass(
    class {
      timer: ReturnType<typeof setTimeout> | null = null;
      dismissed: number | null = null; // start of the link Esc closed, reset when the caret leaves it
      wanted: PreviewTarget | null = null;
      constructor(readonly view: EditorView) {}
      update(u: ViewUpdate) {
        if (!u.selectionSet && !u.focusChanged && !u.docChanged) return;
        const sel = u.state.selection.main;
        const target = u.view.hasFocus && sel.empty && !u.docChanged ? previewTargetAt(u.view, sel.head) : null;
        if (this.dismissed !== null && target?.from !== this.dismissed) this.dismissed = null;
        const same = target && this.wanted && target.from === this.wanted.from && target.pageId === this.wanted.pageId;
        if (same) return;
        this.cancel();
        this.wanted = target;
        if (!target || this.dismissed === target.from) return;
        this.timer = setTimeout(() => {
          this.timer = null;
          void resolveCard(this.view, target).then((tooltip) => {
            if (!tooltip || this.wanted !== target) return; // the caret moved while loading
            this.view.dispatch({ effects: setFocusCard.of({ target, tooltip }) });
          });
        }, LINK_PREVIEW_DELAY_MS);
      }
      cancel() {
        if (this.timer) { clearTimeout(this.timer); this.timer = null; }
      }
      destroy() { this.cancel(); this.wanted = null; }
    },
    {
      eventHandlers: {
        blur(_e, view) {
          if (view.state.field(focusCardField, false)) view.dispatch({ effects: setFocusCard.of(null) });
          return false;
        },
      },
    },
  );

  // Esc is not consumed, so vim and other Esc bindings still run.
  const escCloses = Prec.highest(EditorView.domEventHandlers({
    keydown(e, view) {
      if (e.key !== "Escape") return false;
      const plugin = view.plugin(focusCardPlugin);
      const open = view.state.field(focusCardField, false);
      if (open && plugin) plugin.dismissed = open.target.from;
      else if (plugin?.wanted) plugin.dismissed = plugin.wanted.from; // Esc during the delay cancels the card
      plugin?.cancel();
      view.dispatch({ effects: [setFocusCard.of(null), closeHoverTooltips] });
      return false;
    },
  }));

  return [
    hoverTooltip(async (view, pos) => {
      const target = previewTargetAt(view, pos);
      if (!target) return null;
      const focused = view.state.field(focusCardField, false);
      if (focused && focused.target.from === target.from) return null; // already shown for the caret
      return resolveCard(view, target);
    }, { hoverTime: LINK_PREVIEW_DELAY_MS }),
    focusCardField,
    focusCardPlugin,
    escCloses,
    titleLinkCardTheme,
  ];
}
