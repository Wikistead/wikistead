// What an extension tells AI assistants about its macros, and the rules that text has to
// pass. It is written by a third party and read by a model that holds a member's permissions, so:
//   - it is a fixed set of short fields, never free Markdown that could carry its own headings;
//   - characters an admin cannot see on the approval screen are refused (validateManifest);
//   - the host writes the fence or directive around an example, so the example always parses;
//   - an admin approves the exact text (assistantTextHash), at install and whenever an update changes it.
// This limits prompt injection and does not remove it: a plain sentence can still try to persuade a
// model. The boundary is what the tools may do (OpenFGA, scope, plan), not this file.

import { isDirectiveClose, resolveDirectiveRanges } from "@wikistead/macro-render";
import { canonicalJson, type PackageCrypto } from "./package.js";
import type { ExtensionManifest, MacroContribution } from "./manifest.js";

/** The fields a macro gives to AI assistants. All are plain text, and `example` is the body only. */
export interface MacroSyntax {
  /** What the macro shows. One line. */
  readonly summary: string;
  /** When to choose it. One line. */
  readonly whenToUse: string;
  /** What goes inside the block. */
  readonly bodyFormat: string;
  /** A worked example of the body, without the surrounding fence or directive. */
  readonly example: string;
}

export const MACRO_SYNTAX_LIMITS = { summary: 120, whenToUse: 200, bodyFormat: 400, example: 1000 } as const;
export const MAX_MACROS_PER_EXTENSION = 20;

const HEADING_RE = /^\s{0,3}(#{1,6}(\s|$)|(=+|-{2,})\s*$)/;
const FENCE_RE = /^\s*(`{3,}|~{3,}|:{3,})/;
const URL_RE = /[a-z][a-z0-9+.-]*:\/\/|\bwww\.|\b(?:data|javascript|mailto):|\]\(/i;

/** The macro's source as a page would hold it: the host writes the wrapper, the author only the body. */
export function wrapExample(kind: MacroContribution["kind"], name: string, body: string): string {
  return kind === "fence" ? `\`\`\`${name}\n${body}\n\`\`\`` : `:::${name}\n${body}\n:::`;
}

function closesItsWrapper(kind: MacroContribution["kind"], name: string, body: string): boolean {
  if (kind === "fence") return body.split("\n").some((l) => /^ {0,3}`{3,}[ \t]*$/.test(l));
  if (isDirectiveClose(body.split("\n", 1)[0]!, 3)) return true;
  // Nested directives are fine as long as the whole text is still a single closed block.
  const whole = wrapExample(kind, name, body);
  const outer = resolveDirectiveRanges(whole)[0];
  return !outer || outer.name !== name || !outer.closed || outer.from !== 0 || outer.to !== whole.length;
}

/** Shape rules beyond "a visible string within its cap", which validateManifest checks for every text. */
export function syntaxShapeErrors(s: MacroSyntax, kind: MacroContribution["kind"], names: readonly string[], at: string): string[] {
  const errors: string[] = [];
  for (const f of ["summary", "whenToUse", "bodyFormat"] as const) {
    const lines = s[f].split("\n");
    if (lines.some((l) => HEADING_RE.test(l))) errors.push(`${at}.${f} must not contain a heading`);
    if (lines.some((l) => FENCE_RE.test(l))) errors.push(`${at}.${f} must not contain a code fence or directive`);
    if (f !== "bodyFormat" && URL_RE.test(s[f])) errors.push(`${at}.${f} must not contain a link or web address`);
  }
  if (names.some((n) => closesItsWrapper(kind, n, s.example))) errors.push(`${at}.example must not close the block it is shown in`);
  return errors;
}

export interface AssistantMacroText extends MacroSyntax {
  readonly kind: MacroContribution["kind"];
  readonly names: readonly string[];
}
export interface AssistantText {
  /** The extension's name travels with its macros, so it is part of what is approved. */
  readonly name: string;
  readonly macros: readonly AssistantMacroText[];
}

/** Everything an extension's author wrote that reaches an AI assistant. Null when there is nothing. */
export function assistantText(m: ExtensionManifest): AssistantText | null {
  const macros = m.contributes.macros ?? [];
  if (macros.length === 0) return null;
  return {
    name: m.name,
    macros: macros.map(({ kind, names, syntax }) => ({
      kind, names, summary: syntax.summary, whenToUse: syntax.whenToUse, bodyFormat: syntax.bodyFormat, example: syntax.example,
    })),
  };
}

export const assistantTextChanged = (running: ExtensionManifest, candidate: ExtensionManifest): boolean =>
  canonicalJson(assistantText(running)) !== canonicalJson(assistantText(candidate));

/** What an admin's approval binds to, so the text approved is the text they were shown. */
export const assistantTextHash = (m: ExtensionManifest, c: Pick<PackageCrypto, "sha256Hex">): string =>
  c.sha256Hex(canonicalJson(assistantText(m)));
