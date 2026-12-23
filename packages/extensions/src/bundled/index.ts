// Bundled extensions: shipped with the product, enabled by default, and can be turned off per
// workspace. The manifest set, HTML renderer and MCP syntax reference all read this list.
import type { MacroHtmlDescriptor } from "@wikistead/macro-render";
import type { ExtensionManifest } from "../manifest.js";
import { mermaidHtml, mermaidManifest } from "./mermaid/manifest.js";

export interface BundledExtension {
  readonly manifest: ExtensionManifest;
  /** In-process HTML renders for the macros whose manifest says `html: { bundled: true }`. */
  readonly html: Readonly<Record<string, MacroHtmlDescriptor>>;
}

export const BUNDLED_EXTENSIONS: readonly BundledExtension[] = [
  { manifest: mermaidManifest, html: mermaidHtml },
];

export function findBundledExtension(id: string): BundledExtension | undefined {
  return BUNDLED_EXTENSIONS.find((b) => b.manifest.id === id);
}
