// Mermaid bundled extension: manifest and published-HTML render. The editor side lives in the
// editor's mermaid folder.
import { html, type MacroHtmlDescriptor, type SafeHtml } from "@wikistead/macro-render";
import type { ExtensionManifest } from "../../manifest.js";

export const MERMAID_EXTENSION_ID = "com.wikistead.mermaid";

export const mermaidManifest: ExtensionManifest = {
  id: MERMAID_EXTENSION_ID,
  version: "1.0.0",
  name: "Mermaid diagrams",
  description: "Draws flowcharts, sequence diagrams and other Mermaid diagrams from a ```mermaid code block.",
  author: "Wikistead",
  license: "AGPL-3.0-only",
  apiVersion: 1,
  capabilities: ["theme"],
  contributes: {
    macros: [
      {
        kind: "fence",
        names: ["mermaid"],
        // No server-side rendering or mermaid JS in exported HTML; the export carries the source.
        exportFidelity: "degrade",
        syntax: {
          summary: "A diagram drawn from Mermaid text.",
          whenToUse: "For a flow, sequence, state, class, entity-relationship or Gantt diagram that people should be able to edit as text.",
          bodyFormat: "Mermaid source. The first line names the diagram type: flowchart TD, sequenceDiagram, stateDiagram-v2, classDiagram, erDiagram or gantt.\nPut a label in double quotes when it contains brackets or punctuation.",
          example: "flowchart TD\n  A[Draft] --> B{Reviewed?}\n  B -->|Yes| C[Publish]\n  B -->|No| A",
        },
        html: { bundled: true },
        liveRender: "in-process",
        richEdit: "in-process",
      },
    ],
  },
};

// Exported as escaped source in <pre class="mermaid">, which mermaid-enabled viewers render.
export function mermaidHtmlRender(body: string): SafeHtml {
  return html`<pre class="mermaid">${body}</pre>`;
}

export const mermaidHtml: Record<string, MacroHtmlDescriptor> = {
  mermaid: { exportFidelity: "degrade", htmlRender: mermaidHtmlRender },
};
