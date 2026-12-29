import { resolveDirectiveRanges } from "./directive-parser.js";
import { maskCodeBlocks } from "./headings.js";
import { MCP_SYNTAX_MANIFEST } from "./mcp-manifest.js";

// Warnings for directives that will not render as intended. The page is still valid.

export interface NotationWarning { line: number; message: string }

// The two names that only exist inside another block, so the manifest documents them with their parent.
const INNER_NAMES = ["column", "tab"];

/** `extraNames`: blocks known besides the built-in ones (a workspace's extensions). */
export function checkNotation(md: string, extraNames: readonly string[] = []): NotationWarning[] {
  const known = new Set([...MCP_SYNTAX_MANIFEST.flatMap((e) => e.names), ...INNER_NAMES, ...extraNames]);
  const bodyRequired = new Set(MCP_SYNTAX_MANIFEST.flatMap((e) => (e.bodyRequired ? e.names : [])));
  const masked = maskCodeBlocks(md);
  const out: NotationWarning[] = [];
  let line = 1, counted = 0;
  for (const d of resolveDirectiveRanges(masked)) {
    const { name } = d;
    for (; counted < d.from; counted++) if (masked[counted] === "\n") line++;
    if (!known.has(name)) out.push({ line, message: `":::${name}" is not a known block` });
    if (!d.closed) out.push({ line, message: `":::${name}" is never closed with ":::"` });
    else if (bodyRequired.has(name) && !md.slice(d.bodyFrom, d.bodyTo).trim()) out.push({ line, message: `":::${name}" needs a body` });
  }
  return out;
}
