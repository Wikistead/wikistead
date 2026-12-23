// @wikistead/extensions: the extension manifest, its validation, the workspace manifest set
// and its readers, the frame's CSP and message framing. Shared by apps/web and apps/server, and DOM-free.
export * from "./manifest.js";
export * from "./domains.js";
export * from "./csp.js";
export * from "./grants.js";
export * from "./rpc.js";
export * from "./package.js";
export * from "./manifest-set.js";
export * from "./assistant-text.js";
export * from "./syntax-reference.js";
export * from "./import-result.js";
export { BUNDLED_EXTENSIONS, findBundledExtension, type BundledExtension } from "./bundled/index.js";
export { MERMAID_EXTENSION_ID, mermaidManifest, mermaidHtmlRender } from "./bundled/mermaid/manifest.js";
