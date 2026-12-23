// Everforest syntax highlighting via the --hl-* tokens in tokens.css (light and dark).
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language"
import { tags as t } from "@lezer/highlight"
import type { Extension } from "@codemirror/state"

// Exported so read view, print and export colour code like the editor.
export const everforestHighlightStyle = HighlightStyle.define([
  { tag: [t.keyword, t.modifier, t.controlKeyword, t.operatorKeyword], color: "var(--hl-keyword)" },
  { tag: [t.string, t.special(t.string), t.regexp], color: "var(--hl-string)" },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: "var(--hl-comment)", fontStyle: "italic" },
  { tag: [t.number, t.bool, t.atom, t.literal], color: "var(--hl-number)" },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName], color: "var(--hl-function)" },
  { tag: [t.typeName, t.className, t.namespace, t.definition(t.typeName)], color: "var(--hl-type)" },
  { tag: [t.variableName, t.propertyName, t.attributeValue], color: "var(--hl-variable)" },
  { tag: [t.operator, t.derefOperator, t.punctuation, t.separator, t.bracket], color: "var(--hl-operator)" },
  // Also applies to the Markdown itself, so links use --link and headings keep the text colour.
  { tag: [t.tagName, t.attributeName, t.labelName], color: "var(--hl-meta)" },
  { tag: [t.link, t.url], color: "var(--link)" },
  { tag: [t.heading], fontWeight: "bold" },
  { tag: [t.invalid], color: "var(--danger)" },
])

// Shared by editor and read-only view.
export const everforestHighlight: Extension = syntaxHighlighting(everforestHighlightStyle)
