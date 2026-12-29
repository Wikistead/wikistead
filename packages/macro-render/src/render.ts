import { SafeHtml, html, joinSafe, unsafeHtml } from "./safe-html.js";
import { walkMarkdown, mdParser, type MdSink, type MdOpenRole, type MdLeafRole, type MdRoleData } from "./md-visitor.js";
import { parseFenceInfo } from "./fence-info.js";
import { renderMathHtml } from "./math.js";
import type { FormulaTotal } from "./math-limit.js";

// DOM-free markdown → HTML renderer for published pages and static export, implemented as a sink
// over md-visitor.ts. All user text goes through the SafeHtml `html` tag, which escapes it.
// Macros come from an injected registry so this package does not depend on the editor. Macros with
// exportFidelity "degrade" are reported so the caller can note that the export is simplified.

export { mdParser };

export interface MacroHtmlDescriptor {
  readonly exportFidelity: "preserve" | "degrade";
  // `renderInner` renders a nested Markdown body. Container directives use it. `label` is the
  // directive's `[label]`.
  htmlRender(body: string, renderInner?: (md: string) => SafeHtml, label?: string): SafeHtml;
}

export interface MacroHtmlRegistry {
  fence(lang: string): MacroHtmlDescriptor | undefined;
  directive(name: string): MacroHtmlDescriptor | undefined;
}

const EMPTY_REGISTRY: MacroHtmlRegistry = { fence: () => undefined, directive: () => undefined };

// No per-block fidelity badge is drawn. Degraded macros are only reported.
function withFidelity(_name: string, _fidelity: "preserve" | "degrade", body: SafeHtml, note?: (name: string) => void): SafeHtml {
  void note;
  return body;
}

// Fixed tag names, so emitting them via unsafeHtml is safe.
const PLAIN_TAGS: Partial<Record<MdOpenRole, string>> = {
  h1: "h1", h2: "h2", h3: "h3", h4: "h4", h5: "h5", h6: "h6",
  p: "p", blockquote: "blockquote", ul: "ul", ol: "ol", li: "li",
  em: "em", strong: "strong", s: "s", mark: "mark",
  table: "table", thead: "thead", tbody: "tbody", tr: "tr", th: "th", td: "td",
};

interface Frame { role: MdOpenRole | null; prefix: SafeHtml; suffix: SafeHtml; parts: SafeHtml[]; blockContainer: boolean }

// Kept for a whole page: nested renders share it, so what is inside containers counts too.
interface PageState {
  /** Degraded macros in document order. */
  degraded: string[];
  formulas: FormulaTotal;
}
const newPage = (): PageState => ({ degraded: [], formulas: { tokens: 0 } });

// A stack of frames: open pushes the role's prefix/suffix, close folds the frame into its parent.
class HtmlSink implements MdSink {
  private stack: Frame[] = [{ role: null, prefix: html``, suffix: html``, parts: [], blockContainer: true }];
  private readonly note = (name: string) => { this.page.degraded.push(name) };
  constructor(private macros: MacroHtmlRegistry, readonly page: PageState = newPage()) {}

  result(): SafeHtml { return joinSafe(this.stack[0]!.parts); }
  private top(): Frame { return this.stack[this.stack.length - 1]!; }
  private emit(s: SafeHtml): void { this.top().parts.push(s); }

  open(role: MdOpenRole, data?: MdRoleData): void {
    let prefix: SafeHtml;
    let suffix: SafeHtml;
    switch (role) {
      case "link":
        if (data?.href != null) { prefix = html`<a href="${data.href}" rel="noopener noreferrer nofollow">`; suffix = unsafeHtml("</a>"); }
        else { prefix = unsafeHtml("<span>"); suffix = unsafeHtml("</span>"); }
        break;
      case "attachmentRef": prefix = unsafeHtml('<span class="wks-attachment-ref">'); suffix = unsafeHtml("</span>"); break;
      // No href: the member page is not public.
      case "mention": prefix = unsafeHtml('<span class="mention">'); suffix = unsafeHtml("</span>"); break;
      case "footnoteSection": prefix = unsafeHtml('<section class="cm-lp-footnotes" data-testid="footnotes">'); suffix = unsafeHtml("</section>"); break;
      case "footnoteList": prefix = unsafeHtml('<ol class="cm-lp-footnotes-list">'); suffix = unsafeHtml("</ol>"); break;
      case "footnoteItem": {
        const cls = data?.unreferenced ? "cm-lp-footnote-item cm-lp-footnote-unref" : "cm-lp-footnote-item";
        prefix = data?.n != null ? html`<li class="${cls}" id="fn-${String(data.n)}">` : html`<li class="${cls}">`;
        suffix = unsafeHtml("</li>");
        break;
      }
      default: {
        const tag = PLAIN_TAGS[role]!;
        prefix = unsafeHtml(`<${tag}>`);
        suffix = unsafeHtml(`</${tag}>`);
      }
    }
    this.stack.push({ role, prefix, suffix, parts: [], blockContainer: role === "blockquote" || role === "ul" || role === "ol" || role === "li" });
  }

  close(_role: MdOpenRole): void {
    const f = this.stack.pop()!;
    this.emit(joinSafe([f.prefix, ...f.parts, f.suffix]));
  }

  text(s: string): void { this.emit(html`${s}`); }

  leaf(role: MdLeafRole, data?: MdRoleData): void {
    switch (role) {
      // MathML, so the output needs no stylesheet or fonts. Falls back to the escaped TeX.
      case "math": {
        const rendered = renderMathHtml(data?.tex ?? "", !!data?.display, this.page.formulas);
        this.emit(rendered ?? html`${data?.tex ?? ""}`);
        return;
      }
      case "taskMarker":
        this.emit(unsafeHtml(`<input type="checkbox" disabled${data?.checked ? " checked" : ""}>`));
        return;
      case "hr": this.emit(unsafeHtml("<hr>")); return;
      case "br": this.emit(unsafeHtml("<br>")); return;
      case "inlineCode": this.emit(html`<code>${data?.text ?? ""}</code>`); return;
      case "literalBlock": this.emit(html`<p>${data?.text ?? ""}</p>`); return;
      case "footnoteRef":
        this.emit(data?.n != null
          ? html`<sup class="cm-lp-footnote-ref" id="fnref-${String(data.n)}"><a href="#fn-${String(data.n)}">${String(data.n)}</a></sup>`
          : html`<sup class="cm-lp-footnote-ref cm-lp-footnote-undef">?</sup>`);
        return;
      case "footnoteBack": this.emit(html`<a href="#fnref-${String(data?.n ?? "")}" class="cm-lp-footnote-back">↩</a>`); return;
    }
  }

  // Newline between block siblings, only at the root and inside blockquotes and lists.
  blockGap(): void { if (this.top().blockContainer) this.emit(unsafeHtml("\n")); }

  fence(args: { blockName: "FencedCode" | "CodeBlock"; info: string | null; body: string }): void {
    if (args.blockName === "FencedCode" && args.info != null) {
      const lang = args.info.trim().split(/\s+/)[0];
      const macro = lang ? this.macros.fence(lang) : undefined;
      if (macro) {
        // `align=` from the info string, mapped to a fixed class.
        const align = parseFenceInfo(args.info).align;
        try { this.emit(alignWrap(withFidelity(lang!, macro.exportFidelity, macro.htmlRender(args.body), this.note), align)); return; }
        catch { /* a throwing macro falls back to plain code */ }
      }
    }
    this.emit(html`<pre><code>${args.body}</code></pre>`);
  }

  // `:::table{align=}` maps to a fixed class, and the attribute value is never interpolated.
  directive(args: { name: string | null; label: string | null; attrs: Record<string, string> | null; body: string; walkChildren: () => void }): void {
    const macro = args.name ? this.macros.directive(args.name) : undefined;
    if (macro) {
      // Nested bodies render with topLevel=false, so their footnotes stay literal.
      const renderInner = (md: string): SafeHtml => renderDoc(md, this.macros, false, this.page);
      const align = args.name === "table" ? args.attrs?.align : undefined;
      try { this.emit(alignWrap(withFidelity(args.name!, macro.exportFidelity, macro.htmlRender(args.body, renderInner, args.label ?? undefined), this.note), align)); return; }
      catch { /* fall through to the generic box */ }
    }
    // Unknown directive: a generic box around its children.
    this.stack.push({ role: null, prefix: unsafeHtml('<div class="wks-directive">'), suffix: unsafeHtml("</div>"), parts: [], blockContainer: true });
    args.walkChildren();
    const f = this.stack.pop()!;
    this.emit(joinSafe([f.prefix, ...f.parts, f.suffix]));
  }
}

// Alignment for `:::table{align=}` and `align=` diagram fences. Unknown values are ignored.
const ALIGN_CLASS: Record<string, string> = { left: "cm-lp-align-left", right: "cm-lp-align-right", center: "cm-lp-align-center" };

function alignWrap(out: SafeHtml, align: string | undefined): SafeHtml {
  const cls = align === undefined ? undefined : ALIGN_CLASS[align];
  if (!cls) return out;
  return joinSafe([unsafeHtml(`<div class="${cls}">`), out, unsafeHtml("</div>")]);
}

// Renders Markdown to escaped HTML. Without `macros`, only plain Markdown is rendered.
export function renderMarkdownToHtml(src: string, macros: MacroHtmlRegistry = EMPTY_REGISTRY): SafeHtml {
  return renderDoc(src, macros, true);
}

// Same render, plus each degraded macro in document order (duplicates kept). Empty when nothing
// was simplified.
export function renderMarkdownToHtmlWithReport(
  src: string,
  macros: MacroHtmlRegistry = EMPTY_REGISTRY,
): { html: SafeHtml; degraded: string[] } {
  const sink = new HtmlSink(macros);
  walkMarkdown(src, sink, { topLevel: true });
  return { html: sink.result(), degraded: sink.page.degraded };
}

function renderDoc(src: string, macros: MacroHtmlRegistry, topLevel: boolean, page?: PageState): SafeHtml {
  const sink = new HtmlSink(macros, page);
  walkMarkdown(src, sink, { topLevel });
  return sink.result();
}
