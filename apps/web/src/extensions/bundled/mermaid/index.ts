// The bundled mermaid extension: its manifest (shared with the server) and its macros.
import { mermaidManifest } from "@wikistead/extensions";
import type { WebExtension } from "../../../editor/macros/registry";
import { mermaidMacro } from "./mermaid";

export const mermaidExtension: WebExtension = { manifest: mermaidManifest, macros: [mermaidMacro] };
