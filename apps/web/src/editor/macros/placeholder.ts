import i18n from "../../i18n";
import { isChunkLoadError } from "../../lib/chunk-error";
import { clearLoading, failedNotice, recallSize, showLoading, type LoadingShape } from "../../ui/loading-block";
import { findDirectiveMacro, findFenceMacro, type Macro } from "./registry";

// The one template for "cannot show this macro" text. It always names the macro.

export type MacroPlaceholderState =
  /** Nothing authored yet. */
  | "empty-edit" | "empty-open" | "empty-url" | "empty-page"
  /** Content is on its way. */
  | "loading"
  /** No host on this surface. */
  | "no-host"
  /** The user may not see it. The reason is not given. */
  | "hidden"
  /** Source doesn't parse. */
  | "invalid"
  /** It could not be fetched or rendered this time. */
  | "unreachable"
  /** Extension switched off, so its source is shown. */
  | "disabled";

const DETAIL: Record<MacroPlaceholderState, string> = {
  "empty-edit": "macro.nextEdit",
  "empty-open": "macro.nextOpen",
  "empty-url": "macro.nextAddUrl",
  "empty-page": "macro.nextAddPage",
  loading: "macro.stateLoading",
  "no-host": "macro.stateNoHost",
  hidden: "macro.stateHidden",
  invalid: "macro.stateInvalid",
  unreachable: "macro.stateUnreachable",
  disabled: "macro.stateDisabled",
};
const IS_EMPTY = (s: MacroPlaceholderState) => s.startsWith("empty-");

/** The macro's existing product name. */
export function macroDisplayName(macro: Macro): string {
  // `nameKey`: for macros whose palette label is an action.
  const key = macro.nameKey ?? macro.slash?.labelKey;
  return key ? i18n.t(key) : macro.kind === "fence" ? macro.lang : macro.name;
}

function lookup(id: string): Macro | undefined {
  return findFenceMacro(id) ?? findDirectiveMacro(id);
}

/**
 * The sentence shown in place of content. Denied, cyclic and missing references all map to `hidden`,
 * so it never reveals whether a page exists.
 */
export function macroPlaceholder(macro: Macro | string, state: MacroPlaceholderState): string {
  return withDetail(macro, i18n.t(DETAIL[state]), IS_EMPTY(state));
}

/** With a caller-supplied detail (empty `:::tagged` / `:::children`). */
export function macroPlaceholderWithDetail(macro: Macro | string, detail: string): string {
  return withDetail(macro, detail, false);
}

/** For an unshowable page embed, shared so top-level and nested can't differ. A function, so language switches apply. */
export const deniedEmbedLabel = (): string => macroPlaceholder("embed-page", "hidden");

function withDetail(macro: Macro | string, detail: string, empty: boolean): string {
  const m = typeof macro === "string" ? lookup(macro) : macro;
  const name = m ? macroDisplayName(m) : (typeof macro === "string" ? macro : "");
  const text = i18n.t(empty ? "macro.placeholderEmpty" : "macro.placeholder", { name, detail });
  return text.charAt(0).toLocaleUpperCase(i18n.language) + text.slice(1); // some names are written for mid-sentence
}

/** Marks a placeholder. The text is translated, so code detects it by this attribute. */
export const PLACEHOLDER_ATTR = "data-wks-placeholder";

/** Put the placeholder sentence into `el` and record its state. */
export function showPlaceholder(el: Element, macro: Macro | string, state: MacroPlaceholderState): void {
  el.textContent = macroPlaceholder(macro, state);
  el.setAttribute(PLACEHOLDER_ATTR, state);
}

/** The skeleton a macro declares (`loadingShape`), else a diagram for a diagram, else a rectangle. */
export function macroLoadingShape(macro: Macro | string): LoadingShape {
  const m = typeof macro === "string" ? lookup(macro) : macro;
  return m?.loadingShape ?? (m && "diagram" in m && m.diagram ? "diagram" : "rect");
}

/**
 * The shared skeleton, named for `macro`. `key` is the source, so a block that rendered before holds
 * its last height.
 */
export function showMacroLoading(el: HTMLElement, macro: Macro | string, key?: string): void {
  showLoading(el, { shape: macroLoadingShape(macro), label: macroPlaceholder(macro, "loading"), height: key === undefined ? undefined : recallSize(key)?.height });
}

/**
 * "Could not be loaded", with a retry, named for `macro`. When what failed is the app's own code, the
 * button reloads the page instead: the browser will not fetch it again.
 */
export function macroFailed(macro: Macro | string, retry?: () => void, cause?: unknown): HTMLElement {
  const action = isChunkLoadError(cause)
    ? { label: i18n.t("errorBoundary.reload"), run: () => window.location.reload() }
    : retry && { label: i18n.t("common.loadRetry"), run: retry };
  return failedNotice(macroPlaceholder(macro, "unreachable"), action);
}

export function showMacroFailed(el: Element, macro: Macro | string, retry: () => void, cause?: unknown): void {
  el.replaceChildren(macroFailed(macro, retry, cause));
  el.setAttribute(PLACEHOLDER_ATTR, "unreachable");
}
export { clearLoading };
