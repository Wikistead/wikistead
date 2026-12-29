// @wikistead/macro-render: DOM-free Markdown and macro rendering shared by the editor and the server.
export { SafeHtml, html, joinSafe, unsafeHtml, escapeHtml } from "./safe-html.js";
export { safeHref } from "./url-safety.js";
export { HEADINGS, footnoteRefLabel } from "./md-nodes.js";
export { MAX_DIRECTIVE_DEPTH, parseDirectiveOpen, isDirectiveClose, directiveExtension, resolveDirectiveRanges, parseDirectiveAttrs, serializeDirectiveAttrs, type ResolvedDirective } from "./directive-parser.js";
export { highlightExtension } from "./highlight-ext.js";
export { cjkFriendlyEmphasisExtension, cjkFriendlyFlanking, classifyCodePoint, isCjkCodePoint, type FlankClass } from "./cjk-emphasis-ext.js";
export { footnoteExtension } from "./footnote-ext.js";
export { unendedHtmlExtension } from "./unended-html-ext.js";
export { linkEndExtension } from "./link-end-ext.js";
export { linkReferenceExtension } from "./link-reference-ext.js";
export { quoteMarksExtension } from "./quote-marks-ext.js";
export { markerLimitExtension } from "./marker-limit-ext.js";
export { MAX_BLOCK_DEPTH, nestingLimitExtension } from "./nesting-limit-ext.js";
export { spaceRunExtension } from "./space-run-ext.js";
export { renderMarkdownToHtml, renderMarkdownToHtmlWithReport, mdParser } from "./render.js";
export { findMathSpans, mathOptions, renderMathHtml, type MathSpan } from "./math.js";
export type { MacroHtmlDescriptor, MacroHtmlRegistry } from "./render.js";
export { MAX_ADDED_CELLS, walkMarkdown, walkInlineMarkdown, walkCellMarkdown, pipeCellToText, textToPipeCell, memberMentionId } from "./md-visitor.js";
export { readerText, readerSnippet } from "./reader-text.js";
export { extractMemberMentions } from "./mentions.js";
export type { MdSink, MdOpenRole, MdLeafRole, MdRoleData, MdInlineSource } from "./md-visitor.js";
export { slugify, extractHeadingsFromMarkdown, sliceSectionBySlug, sliceBlockByAnchor, findSectionsByTitle, maskCodeBlocks, maskCode, headingText } from "./headings.js";
export { MCP_SYNTAX_MANIFEST, renderMcpSyntaxSections, type McpSyntaxEntry } from "./mcp-manifest.js";
export { parseFrontmatterBlock, planFrontmatterTags } from "./frontmatter.js";
export { checkNotation, type NotationWarning } from "./notation.js";
export type { MdHeading, MdSection } from "./headings.js";
export {
  parseLayoutItems,
  columnsHtmlRender, tabsHtmlRender, detailsHtmlRender,
  CALLOUT_TYPES, calloutHtmlRender, todoHtmlRender,
  tableHtmlRender, transcludeHtmlRender, embedHtmlRender,
  plantumlHtmlRender, excalidrawHtmlRender,
  builtinDirectiveDescriptors, builtinFenceDescriptors, builtinMacroRegistry,
} from "./directives.js";
export type { CalloutType } from "./directives.js";
export { parseFenceInfo, parseFenceLine, serializeFenceInfo } from "./fence-info.js";
export type { FenceInfo, FenceAlign } from "./fence-info.js";
