// canRunExtension (the decision) and the readers derived from the manifest set
// (test 7): removing mermaid's manifest removes it from the HTML renderer and the MCP reference.
import { describe, expect, it } from "vitest";
import { renderMarkdownToHtml, MCP_SYNTAX_MANIFEST } from "@wikistead/macro-render";
import {
  activeExtensions,
  BUNDLED_EXTENSIONS,
  canRunExtension,
  EMPTY_STATE,
  mermaidManifest,
  MERMAID_EXTENSION_ID,
  validateManifest,
  workspaceHtmlRegistry,
  workspaceSyntaxSections,
  type ExtensionManifest,
  type InstalledExtension,
  type WorkspaceExtensionState,
} from "./index.js";

const INSTALLED = { origin: "installed" as const, importMaxBytes: 50_000_000 };

function thirdParty(over: Partial<ExtensionManifest> = {}): ExtensionManifest {
  return {
    id: "com.example.charts",
    version: "1.0.0",
    name: "Charts",
    description: "Draws charts.",
    author: "Example",
    license: "MIT",
    apiVersion: 1,
    capabilities: ["theme"],
    contributes: {
      macros: [{
        kind: "fence", names: ["chart"], exportFidelity: "degrade",
        syntax: { summary: "Bar and line charts.", whenToUse: "For numbers people compare.", bodyFormat: "One label, value pair per line.", example: "Jan, 3\nFeb, 5" },
        html: { declarative: { element: "pre", className: "chart", content: "source" } },
        liveRender: "frame",
      }],
    },
    ...over,
  };
}

describe("bundled manifests", () => {
  it("accepts the bundled mermaid manifest as bundled, and refuses it as an installed package", () => {
    expect(validateManifest(mermaidManifest, { origin: "bundled", importMaxBytes: 1 }).ok).toBe(true);
    const r = validateManifest(mermaidManifest, INSTALLED);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors.join("\n")).toMatch(/only a bundled extension renders its own HTML/);
      expect(r.errors.join("\n")).toMatch(/an installed extension always runs in a frame/);
    }
  });

});

const install = (over: Partial<InstalledExtension> = {}): InstalledExtension => ({
  installId: "i1", manifest: thirdParty(), enabled: true, revoked: false, grantedCapabilities: ["theme"], grantedDomains: [], ...over,
});

describe("canRunExtension", () => {
  it("a bundled extension runs unless switched off", () => {
    expect(canRunExtension(EMPTY_STATE, MERMAID_EXTENSION_ID)).toBe(true);
    expect(canRunExtension({ ...EMPTY_STATE, disabledBundled: new Set([MERMAID_EXTENSION_ID]) }, MERMAID_EXTENSION_ID)).toBe(false);
  });
  it("an installed extension needs installed ∧ enabled ∧ not revoked", () => {
    expect(canRunExtension(EMPTY_STATE, "com.example.charts")).toBe(false);
    expect(canRunExtension({ ...EMPTY_STATE, installed: [install()] }, "com.example.charts")).toBe(true);
    expect(canRunExtension({ ...EMPTY_STATE, installed: [install({ enabled: false })] }, "com.example.charts")).toBe(false);
    expect(canRunExtension({ ...EMPTY_STATE, installed: [install({ revoked: true })] }, "com.example.charts")).toBe(false);
  });
  it("an install cannot claim a macro name the platform owns", () => {
    const squatter = install({ manifest: thirdParty({ id: "com.example.squat", contributes: { macros: [{ ...thirdParty().contributes.macros![0]!, names: ["mermaid"] }] } }) });
    const active = activeExtensions({ ...EMPTY_STATE, installed: [squatter] });
    expect(active.map((a) => a.manifest.id)).toEqual([MERMAID_EXTENSION_ID]);
  });
});

describe("the readers are derived from the manifest set", () => {
  const md = "```mermaid\ngraph TD; A-->B\n```";
  const on: WorkspaceExtensionState = EMPTY_STATE;
  const off: WorkspaceExtensionState = { ...EMPTY_STATE, disabledBundled: new Set([MERMAID_EXTENSION_ID]) };

  it("the core MCP list no longer names mermaid as a core macro", () => {
    expect(MCP_SYNTAX_MANIFEST.flatMap((e) => e.names)).not.toContain("mermaid");
  });

  it("when enabled, HTML renders through mermaid's own render and the MCP reference documents it", () => {
    const active = activeExtensions(on);
    expect(renderMarkdownToHtml(md, workspaceHtmlRegistry(active)).value).toContain('<pre class="mermaid">');
    expect(workspaceSyntaxSections(active, "Wikistead")).toContain("### `mermaid`");
  });

  it("when switched off, HTML keeps a plain code block and the MCP reference drops it", () => {
    const active = activeExtensions(off);
    const out = renderMarkdownToHtml(md, workspaceHtmlRegistry(active)).value;
    expect(out).not.toContain('class="mermaid"');
    expect(out).toContain("graph TD; A--&gt;B");
    expect(workspaceSyntaxSections(active, "Wikistead")).not.toContain("mermaid");
  });

  it("removing mermaid's manifest from the bundled list removes it from both server readers", () => {
    const without = BUNDLED_EXTENSIONS.filter((b) => b.manifest.id !== MERMAID_EXTENSION_ID);
    const active = activeExtensions(on, without);
    expect(renderMarkdownToHtml(md, workspaceHtmlRegistry(active)).value).not.toContain('class="mermaid"');
    expect(workspaceSyntaxSections(active, "Wikistead")).not.toContain("mermaid");
  });

  it("an installed macro publishes as template with escaped source, or a code block", () => {
    const active = activeExtensions({ ...EMPTY_STATE, installed: [install()] });
    const out = renderMarkdownToHtml("```chart\n<img src=x onerror=alert(1)>\n```", workspaceHtmlRegistry(active)).value;
    expect(out).toContain('<pre class="wks-ext com-example-charts chart">');
    expect(out).not.toContain("<img");
    const disabled = activeExtensions({ ...EMPTY_STATE, installed: [install({ enabled: false })] });
    expect(renderMarkdownToHtml("```chart\nx\n```", workspaceHtmlRegistry(disabled)).value).not.toContain("wks-ext");
  });
});
