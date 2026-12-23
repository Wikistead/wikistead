// Bundled extensions, one folder each. The server reads the same manifests from
// @wikistead/extensions, and a test keeps the two lists equal.
import type { WebExtension } from "../../editor/macros/registry";
import { mermaidExtension } from "./mermaid";

export const BUNDLED_WEB_EXTENSIONS: readonly WebExtension[] = [mermaidExtension];
