// Per-macro documentation for the MCP `get_syntax_reference` tool. Every registered core macro
// name must appear in some entry's `names` (checked by mcp-manifest-lockstep.test.ts); extensions
// document their macros in their own manifests. General format docs live in mcp.ts.
export interface McpSyntaxEntry {
  /** The registry names (fence langs / directive names) this entry documents. */
  names: string[];
  /** Grouping heading in the generated reference ("Callouts (admonitions)", "Diagrams (fenced code)", …). */
  section: string;
  /** The syntax documentation itself, verbatim markdown (a fenced example block or a bullet line). */
  syntax: string;
  /** Optional one-liner constraints appended after the syntax block. */
  notes?: string;
  /** The block shows nothing useful when its body is empty (worth a warning to the writer). */
  bodyRequired?: true;
}

export const MCP_SYNTAX_MANIFEST: readonly McpSyntaxEntry[] = [
  {
    names: ["note", "info", "tip", "warning", "danger"],
    section: "Callouts (admonitions)",
    syntax: "```\n:::note\nBody markdown.\n:::\n```",
    notes: "Types: `note`, `info`, `tip`, `warning`, `danger`.",
  },
  {
    names: ["details"],
    section: "Collapsible & layout",
    syntax: "- Details/disclosure: `:::details[Summary]` … `:::`",
  },
  {
    names: ["columns"],
    section: "Collapsible & layout",
    syntax: "- Columns: `:::columns` with inner `:::column` items … `:::`",
  },
  {
    names: ["tabs"],
    section: "Collapsible & layout",
    syntax: "- Tabs: `:::tabs` with inner `:::tab[Label]` items … `:::`",
  },
  {
    names: ["todo"],
    section: "Task list with a progress ring",
    syntax: "```\n:::todo[My tasks]\n- [ ] a task\n- [x] done\n:::\n```",
    notes: "(Plain GFM `- [ ]` task lists also work without the wrapper.)",
  },
  {
    names: ["plantuml"],
    section: "Diagrams (fenced code)",
    syntax: "- PlantUML: ```plantuml``` … `@startuml` … `@enduml` … closing fence.",
  },
  {
    names: ["excalidraw"],
    section: "Diagrams (fenced code)",
    syntax: "- Excalidraw: ```excalidraw``` (drawn in the editor).",
  },
  {
    names: ["tagged"],
    section: "Dynamic lists (read-only)",
    syntax: "- Pages carrying a tag: `:::tagged` … `<tag name>` … `:::`",
    bodyRequired: true,
  },
  {
    names: ["children"],
    section: "Dynamic lists (read-only)",
    syntax: "- This page's child pages: `:::children` … `:::` (empty body)",
    notes:
      "Both render auto-updating, read-only lists. (`:::query` and `:::backlinks` no longer exist; backlinks\nlive in the Related side panel.)",
  },
  {
    names: ["embed-page"],
    section: "Embeds & transclusion",
    syntax: "- Embed another page's content: `:::embed-page` … `<pageId>` … `:::`",
    bodyRequired: true,
  },
  {
    names: ["embed-external"],
    section: "Embeds & transclusion",
    syntax: "- Embed an allowlisted external URL: `:::embed-external` … `<url>` … `:::`",
    bodyRequired: true,
  },
  {
    names: ["table"],
    section: "Tables (rich)",
    syntax: "Standard GFM tables work. For HTML-bodied tables: `:::table` … HTML … `:::`.",
    bodyRequired: true,
  },
];

// Sections in first-appearance order, entries in manifest order, so the output is deterministic.
// Core macros only; @wikistead/extensions renders extension sections.
export function renderMcpSyntaxSections(): string {
  const sections = new Map<string, string[]>();
  for (const e of MCP_SYNTAX_MANIFEST) {
    const blocks = sections.get(e.section) ?? [];
    blocks.push(e.notes ? `${e.syntax}\n${e.notes}` : e.syntax);
    sections.set(e.section, blocks);
  }
  return [...sections].map(([title, blocks]) => `## ${title}\n${blocks.join("\n")}`).join("\n\n");
}
