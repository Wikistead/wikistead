import { walkMarkdown, type MdSink, type MdOpenRole, type MdRoleData } from "./md-visitor.js";
import { builtinMacroRegistry } from "./directives.js";
import { html, type SafeHtml } from "./safe-html.js";
import type { MacroHtmlRegistry } from "./render.js";

// Member ids mentioned in a Markdown body. Uses the same visitor as the HTML export, so a member
// counts as mentioned exactly when the export renders a mention for them. Mentions inside code do
// not count. Directives go through the macro registry, so only Markdown bodies are searched
// (`:::callout` yes, `:::table` no).
export function extractMemberMentions(src: string, macros: MacroHtmlRegistry = builtinMacroRegistry()): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  walkMarkdown(src, new MentionSink(macros, (id) => { if (!seen.has(id)) { seen.add(id); out.push(id); } }), { topLevel: false });
  return out;
}

const NOTHING: SafeHtml = html``;

class MentionSink implements MdSink {
  constructor(private macros: MacroHtmlRegistry, private found: (id: string) => void) {}
  open(role: MdOpenRole, data?: MdRoleData): void {
    if (role === "mention" && data?.memberId) this.found(data.memberId);
  }
  close(): void {}
  text(): void {}
  leaf(): void {}
  blockGap(): void {}
  fence(): void {}
  directive(args: { name: string | null; label: string | null; body: string; walkChildren: () => void }): void {
    const macro = args.name ? this.macros.directive(args.name) : undefined;
    if (macro) {
      const renderInner = (md: string): SafeHtml => {
        walkMarkdown(md, new MentionSink(this.macros, this.found), { topLevel: false });
        return NOTHING;
      };
      try { macro.htmlRender(args.body, renderInner, args.label ?? undefined); return; }
      catch { /* fall back to the children, as the export does */ }
    }
    args.walkChildren();
  }
}
