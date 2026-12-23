import type { TFunction } from "i18next";

// CM localizes its find panel by looking up its English strings here, so keys must be byte-identical
// to @codemirror/search's phrase() calls.
export function buildSearchPhrases(t: TFunction): Record<string, string> {
  return {
    "Find": t("editorSearch.find"),
    "Replace": t("editorSearch.replacePlaceholder"),
    "next": t("editorSearch.next"),
    "previous": t("editorSearch.previous"),
    "all": t("editorSearch.all"),
    "match case": t("editorSearch.matchCase"),
    "by word": t("editorSearch.byWord"),
    "regexp": t("editorSearch.regexp"),
    "replace": t("editorSearch.replace"),
    "replace all": t("editorSearch.replaceAll"),
    "close": t("editorSearch.close"),
    "current match": t("editorSearch.currentMatch"),
    "replaced $ matches": t("editorSearch.replacedMatches"),
    "replaced match on line $": t("editorSearch.replacedOnLine"),
    "on line": t("editorSearch.onLine"),
    "Go to line": t("editorSearch.goToLine"),
    "go": t("editorSearch.go"),
  };
}
