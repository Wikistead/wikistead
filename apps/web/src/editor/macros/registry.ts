// Macro registry. A macro renders a code fence or ::: directive whose source stays plain text in the
// Y.Text.
//
// Trust boundary: render functions receive only `MacroContext` (no EditorView, Yjs doc, auth, DB or
// storage). First-party macros use the same API, so sandboxing enforces an existing boundary.

import type { SafeHtml } from "./safe-html";
import { ALLOWED_CAPABILITIES } from "./macro-registry";
import type { ExtensionManifest } from "@wikistead/extensions";

export type MacroTheme = "light" | "dark";

// Brand so plain strings must go through `asMacroSource`.
declare const MACRO_SOURCE: unique symbol;
export type MacroSource = string & { readonly [MACRO_SOURCE]: true };
export function asMacroSource(s: string): MacroSource {
  return s as MacroSource;
}

// `/` palette entry. labelKey is an i18n key and caret is an offset in insert.
export interface MacroSlash {
  readonly labelKey: string;
  readonly keywords: string;
  readonly insert: string;
  readonly caret?: number;
  // Inline SVG for a bundled extension. It is a constant from our code and never comes from an installed package.
  readonly icon?: string;
}

// The whole host surface a macro may touch. Every field widens the sandbox's attack surface.
// `createMacroSdk` builds it per dispatch. Optional members need the capability.
export interface MacroContext {
  readonly theme: MacroTheme;
  /** Granted capabilities. */
  readonly capabilities?: readonly string[];
  /** Render body markdown at an offset inside it (never a document position). */
  readonly renderMarkdown?: (src: string, relativeOffset?: number) => DocumentFragment;
  /** Opaque per-instance token for display state. */
  readonly instanceKey?: string;
  /** Ask for a host-filled slot (values only). `null` = no host, show a placeholder. */
  readonly hostSlot?: (
    params: { kind: "list"; source: "tagged" | "children"; query?: string } | { kind: "embed"; url: string },
  ) => HTMLElement | null;
}

// Modal editors mount outside CodeMirror so React (Excalidraw) never enters it. The body is written
// back to the source range.
export interface MacroModalController {
  getBody(): MacroSource; // written back on save
  destroy(): void;
}
// Ephemeral collab session for a co-edited modal, passed separately so MacroContext stays {theme}.
// The scene lives in `doc` and is flushed to the fence via getBody on close.
export interface HostEphemeralCollab {
  readonly doc: import("yjs").Doc;
  readonly awareness?: unknown;
  destroy(): void;
}
export interface MacroModalEditor {
  // Async for lazy loading. `hostCollab` is passed only to collab macros.
  mount(container: HTMLElement, body: MacroSource, ctx: MacroContext, hostCollab?: HostEphemeralCollab): Promise<MacroModalController>;
}
// All an inline rich editor gets. Each replaceSource is one offset-invariant Y.Text edit.
export interface InnerEditHost {
  readonly theme: MacroTheme;
  getSource(): MacroSource; // current body
  replaceSource(next: MacroSource): void; // commit
  exit(): void; // Done / Esc
  // Lend focus to an element (e.g. a cell). The host won't reclaim it until end().
  beginTextEdit(target: HTMLElement): { end(): void };
}
export interface InlineController {
  destroy(): void;
}
// Talks only to InnerEditHost, never CodeMirror.
export interface InlineEditor {
  mount(container: HTMLElement, host: InnerEditHost): InlineController;
}
export type RichEditUI =

  | { readonly present: "modal"; readonly editor: MacroModalEditor; readonly collab?: boolean }
  | { readonly present: "inline"; readonly editor: InlineEditor };

// The edit UI contract (supersedes RichEditUI). `save` applies to the Y.Text immediately. Only canvas
// editors (Excalidraw) may flush on close. `handlesEscape` is true while nested vim needs Escape.
export interface EditUIController { destroy(): void; handlesEscape?(): boolean }
export interface EditUI {
  readonly present: "inline" | "modal";
  // "body" (default): inner content, host rewraps. "block": including fences, for editors that change
  // them.
  readonly sourceScope?: "body" | "block";
  // `editEnv` is separate so MacroContext stays {theme}.
  mount(container: HTMLElement, source: MacroSource, ctx: MacroContext, save: (newSource: MacroSource) => void, editEnv?: EditEnv): EditUIController;
}
// Host-lent live-preview surface for an editUI body. The macro gets a handle and never an EditorView.
export interface HostSurfaceOptions {
  readonly parent: HTMLElement;
  readonly doc: MacroSource;
  // "markdown": reading typography; "code": code face.
  readonly kind?: "markdown" | "code";
  readonly testid?: string;
  onInput?(value: MacroSource): void; // preview only, never a doc write
  onCommit?(value: MacroSource): void; // one Y.Text edit
}
export interface HostSurfaceHandle {
  getValue(): MacroSource;
  focus(): void;
  inVimInsert(): boolean; // for Escape handling
  destroy(): void;
}

// Declarative settings: controls plus pure read/write over the source, which the host renders.
export type MacroControl =
  | { readonly kind: "select"; readonly key: string; readonly label: string; readonly options: readonly { readonly value: string; readonly label: string }[] }
  | { readonly kind: "toggle"; readonly key: string; readonly label: string }
  | { readonly kind: "text"; readonly key: string; readonly label: string; readonly placeholder?: string }
  | { readonly kind: "lineRange"; readonly key: string; readonly label: string; readonly placeholder?: string };
export const MACRO_CONTROL_KINDS = ["select", "toggle", "text", "lineRange"] as const;
export type MacroSettingValues = Readonly<Record<string, string | boolean>>;
export interface MacroSettings {
  readonly controls: readonly MacroControl[];
  // Pure and may be called any time.
  read(source: MacroSource): MacroSettingValues;
  write(source: MacroSource, values: MacroSettingValues): MacroSource;
}

// Where Ctrl+Enter lands. Null falls back to editUI.
export interface EnterContext {
  readonly anchor: number; // body offset, the key for display state
}
export interface EnterTarget {
  // Range within the macro's source.
  readonly from: number;
  readonly to: number;
}
export interface EditEnv {
  readonly vim?: boolean;
  // Absent: the macro uses its own pane.
  mountSurface?(opts: HostSurfaceOptions): HostSurfaceHandle;
  // Host-rendered diagram preview. Macros never fetch. Null keeps the source.
  renderDiagram?(source: MacroSource): Promise<import("../live-preview/decorations").DiagramRenderResult>;
}

// Representation levels, most portable first (pipe table, then :::table). The host writes the lowest
// level that fits. Macros without a tier are written verbatim.
export type StandardLayer = "commonmark" | "gfm" | "directive";
export interface MacroLevel {
  readonly id: string; // e.g. "pipe" | "html"
  readonly layer: StandardLayer;
}
export interface MacroTier {
  readonly levels: readonly MacroLevel[]; // lowest first
  // Lossless at `level`?
  canRepresentAt(source: MacroSource, level: MacroLevel): boolean;
  // Re-serialize at `level`.
  toLevel(source: MacroSource, level: MacroLevel): MacroSource;
}

export interface FenceMacro {
  /** The skeleton shown while the block waits. Default: "diagram" for a diagram, else "rect". */
  readonly loadingShape?: "diagram" | "rect" | "rows";
  readonly kind: "fence";
  // e.g. "mermaid".
  readonly lang: string;
  // Synchronous (CM widgets), may fill in later.
  liveRender(body: string, ctx: MacroContext): HTMLElement;
  // Static HTML; SafeHtml rules out string concatenation.
  htmlRender(body: string): SafeHtml;
  // Folded summary label.
  summary(body: string): string;
  // Host services requested. They are intersected with the caller's at dispatch. Absent means the default surface.
  readonly capabilities?: readonly string[];
  // "preserve": source round-trips verbatim; "degrade": lossy export.
  readonly exportFidelity: "preserve" | "degrade";
  readonly richEditUI?: RichEditUI;
  // Behind the edit button. Supersedes richEditUI.
  readonly editUI?: EditUI;
  // Mouse settings over pure source functions.
  readonly settings?: MacroSettings;
  // Most fence macros need none.
  readonly tier?: MacroTier;
  // Fold button. False for diagrams.
  readonly foldable?: boolean;
  // Takes the shared alignment setting.
  readonly diagram?: boolean;
  readonly slash?: MacroSlash; // `/` palette
  // Placeholder name when the palette label is an action.
  readonly nameKey?: string;
}

// A :::name macro is either a container (CSS box, content stays Markdown) or a block (display widget).
// The union keeps them exclusive. Each lists the other's fields as `never`.
interface DirectiveMacroBase {
  /** The skeleton shown while the block waits. Default: "diagram" for a diagram, else "rect". */
  readonly loadingShape?: "diagram" | "rect" | "rows";
  readonly kind: "directive";
  readonly name: string; // :::name
  // Static wrapper. The server renders inner Markdown.
  htmlRender(body: string): SafeHtml;
  readonly capabilities?: readonly string[]; // see FenceMacro
  readonly exportFidelity: "preserve" | "degrade";
  readonly richEditUI?: RichEditUI;
  readonly editUI?: EditUI; // see FenceMacro
  readonly settings?: MacroSettings; // see FenceMacro
  // Ctrl+Enter target in source offsets. `ctx.anchor` keys display state.
  enter?(source: MacroSource, ctx?: EnterContext): EnterTarget | null;
  // Only the table has one.
  readonly tier?: MacroTier;
  readonly slash?: MacroSlash; // `/` palette
  readonly nameKey?: string; // see FenceMacro
}
// Container (callout, details): markers reveal on cursor.
export interface ContainerDirectiveMacro extends DirectiveMacroBase {
  readonly containerClass: string;
  // Typed callouts. The open line then always has a header.
  readonly icon?: string;
  // Collapses to "▸ summary" when the caret is away.
  readonly collapsible?: boolean;
  readonly liveRender?: never;
  readonly revealOnCursor?: never;
}
// Block (table, columns, tabs, transclude).
export interface BlockDirectiveMacro extends DirectiveMacroBase {
  readonly liveRender: (body: string, ctx: MacroContext) => HTMLElement;
  // Reveal raw source when the caret is inside.
  readonly revealOnCursor?: boolean;
  // An empty caret selects the atom. Raw shows only on Ctrl+Enter or a selection. For macros with nothing to
  // type in place.
  readonly atomSelectable?: boolean;
  readonly containerClass?: never;
  readonly icon?: never;
  readonly collapsible?: never;
}
export type DirectiveMacro = ContainerDirectiveMacro | BlockDirectiveMacro;

export type Macro = FenceMacro | DirectiveMacro;

// `editUI.present`, else modal richEditUI, else inline.
export function editModeOf(macro: { editUI?: EditUI; richEditUI?: RichEditUI }): "inline" | "modal" {
  return macro.editUI?.present ?? (macro.richEditUI?.present === "modal" ? "modal" : "inline");
}

// editUI or legacy richEditUI.
export function hasEditUI(macro: { editUI?: EditUI; richEditUI?: RichEditUI }): boolean {
  return !!macro.editUI || !!macro.richEditUI;
}

const FENCE_MACROS = new Map<string, FenceMacro>();
const DIRECTIVE_MACROS = new Map<string, DirectiveMacro>();

// One token the parsers can match, so nothing is unreachable or shadows another.
const MACRO_NAME_RE = /^[A-Za-z0-9_+-]+$/;

// Runtime check for registrations that bypass the types, so they fail at registration.
function validateMacro(macro: Macro): void {
  // Loose view so TS narrowing doesn't assume well-formed fields.
  const m = macro as {
    kind?: unknown; exportFidelity?: unknown; htmlRender?: unknown; summary?: unknown;
    lang?: unknown; name?: unknown; containerClass?: unknown; liveRender?: unknown;
    richEditUI?: { present?: unknown; editor?: { mount?: unknown } };
  };
  if (m.kind !== "fence" && m.kind !== "directive")
    throw new Error(`macro.kind must be "fence" or "directive" (got ${JSON.stringify(m.kind)})`);
  if (m.exportFidelity !== "preserve" && m.exportFidelity !== "degrade")
    throw new Error(`macro exportFidelity must be "preserve" | "degrade" (got ${JSON.stringify(m.exportFidelity)})`);
  if (typeof m.htmlRender !== "function") throw new Error("macro htmlRender must be a function");
  // Only capabilities the host brokers.
  const caps = (macro as { capabilities?: unknown }).capabilities;
  if (caps !== undefined) {
    if (!Array.isArray(caps)) throw new Error("macro capabilities must be an array when present");
    for (const c of caps) {
      if (typeof c !== "string" || !ALLOWED_CAPABILITIES.has(c)) {
        throw new Error(`macro capability ${JSON.stringify(c)} is not brokered by the host (allowed: ${[...ALLOWED_CAPABILITIES].join(", ")})`);
      }
    }
    // Lists depend on the workspace at read time, so export can't reproduce them.
    if (caps.includes("host-list") && m.exportFidelity !== "degrade") {
      // developer-facing throw, never rendered
    throw new Error('a macro declaring "host-list" must set exportFidelity: "degrade" — a host-resolved list cannot be reproduced in a static export');
    }
  }
  const rich = m.richEditUI;
  if (rich !== undefined) {
    if (rich.present !== "modal" && rich.present !== "inline")
      throw new Error(`macro richEditUI.present must be "modal" | "inline" (got ${JSON.stringify(rich.present)})`);
    if (!rich.editor || typeof rich.editor.mount !== "function")
      throw new Error("macro richEditUI.editor must expose a mount() function");
  }
  if (m.kind === "fence") {
    if (typeof m.lang !== "string" || !MACRO_NAME_RE.test(m.lang))
      throw new Error(`invalid fence macro lang: ${JSON.stringify(m.lang)} (must match ${MACRO_NAME_RE})`);
    if (typeof m.liveRender !== "function") throw new Error(`fence macro "${m.lang}" must define liveRender`);
    if (typeof m.summary !== "function") throw new Error(`fence macro "${m.lang}" must define summary`);
  } else {
    if (typeof m.name !== "string" || !MACRO_NAME_RE.test(m.name))
      throw new Error(`invalid directive macro name: ${JSON.stringify(m.name)} (must match ${MACRO_NAME_RE})`);
    const hasContainer = typeof m.containerClass === "string";
    const hasBlock = typeof m.liveRender === "function";
    if (hasContainer && hasBlock)
    // developer-facing throw, never rendered
    throw new Error(`directive macro "${m.name}" declares both containerClass and liveRender — pick one render mode`);
    if (!hasContainer && !hasBlock)
      // developer-facing throw, never rendered
      throw new Error(`directive macro "${m.name}" declares neither containerClass nor liveRender — needs one render mode`);
  }
}

// Throws on duplicates instead of shadowing.
export function registerMacro(macro: Macro): void {
  validateMacro(macro);
  if (macro.kind === "fence") {
    const lang = macro.lang.toLowerCase();
    if (FENCE_MACROS.has(lang)) throw new Error(`duplicate fence macro for language: ${lang}`);
    FENCE_MACROS.set(lang, macro);
  } else {
    const name = macro.name.toLowerCase();
    if (DIRECTIVE_MACROS.has(name)) throw new Error(`duplicate directive macro for name: ${name}`);
    DIRECTIVE_MACROS.set(name, macro);
  }
}

// ── Extensions ────────────────────────────────────────────────────────────────────────────────────
// Extensions contribute macros through manifests. A switched-off extension's macro becomes a
// placeholder (from disabled-macro.ts) and leaves the `/` palette.
export interface WebExtension {
  readonly manifest: ExtensionManifest;
  readonly macros: readonly Macro[];
}
const MACRO_EXTENSION = new Map<string, string>(); // "fence:<lang>" | "directive:<name>" → extension id
let disabledExtensions: ReadonlySet<string> = new Set();
let disabledFactory: ((m: Macro, extensionId: string) => Macro) | null = null;
const disabledCache = new Map<string, Macro>();
const keyOf = (m: Macro) => (m.kind === "fence" ? `fence:${m.lang.toLowerCase()}` : `directive:${m.name.toLowerCase()}`);

export function registerExtension(ext: WebExtension): void {
  // Must match the manifest, which server HTML and MCP readers use.
  const declared = (ext.manifest.contributes.macros ?? []).flatMap((c) => c.names.map((n) => `${c.kind}:${n.toLowerCase()}`)).sort();
  const given = ext.macros.map(keyOf).sort();
  if (JSON.stringify(declared) !== JSON.stringify(given)) {
    throw new Error(`extension ${ext.manifest.id}: macros ${given.join(", ")} do not match its manifest (${declared.join(", ")})`);
  }
  // Otherwise DEFAULT_DECLARED (with `host-embed`) would apply. Require explicit, admin-visible
  // capabilities.
  for (const m of ext.macros) {
    const caps = m.capabilities;
    if (!caps) throw new Error(`extension ${ext.manifest.id}: macro ${keyOf(m)} must declare its capabilities explicitly`);
    const outside = caps.filter((c) => !(ext.manifest.capabilities as readonly string[]).includes(c));
    if (outside.length) throw new Error(`extension ${ext.manifest.id}: macro ${keyOf(m)} declares ${outside.join(", ")}, which its manifest does not list`);
  }
  for (const m of ext.macros) {
    registerMacro(m);
    MACRO_EXTENSION.set(keyOf(m), ext.manifest.id);
  }
}

/** Owning extension, or undefined for core macros. */
export function extensionOfMacro(m: Macro): string | undefined {
  return MACRO_EXTENSION.get(keyOf(m));
}

/** Replaces the previous set. */
export function setDisabledExtensions(ids: Iterable<string>): void {
  disabledExtensions = new Set(ids);
  disabledCache.clear();
  markExtensionStateSettled();
}

// Share-link and public pages wait for the extension switches before mounting, so a disabled macro
// isn't drawn by a race.
let extensionStateSettled = false;
const settledListeners = new Set<() => void>();

export function markExtensionStateSettled(): void {
  if (extensionStateSettled) return;
  extensionStateSettled = true;
  for (const fn of [...settledListeners]) fn();
}

export function isExtensionStateSettled(): boolean {
  return extensionStateSettled;
}

export function subscribeExtensionState(fn: () => void): () => void {
  settledListeners.add(fn);
  return () => { settledListeners.delete(fn); };
}

/** Tests only: back to "not read yet". */
export function resetExtensionStateForTests(): void {
  extensionStateSettled = false;
  disabledExtensions = new Set();
  disabledCache.clear();
}

export function isExtensionDisabled(id: string): boolean {
  return disabledExtensions.has(id);
}

export function setDisabledMacroFactory(f: (m: Macro, extensionId: string) => Macro): void {
  disabledFactory = f;
  disabledCache.clear();
}

// ── Installed extensions ──────────────────────────────────────────────────────────────────────────
// Always framed, looked up after compiled-in macros so they can't take a platform name, with no
// in-process host capabilities and no palette entry.
const INSTALLED_FENCE = new Map<string, FenceMacro>();
const INSTALLED_DIRECTIVE = new Map<string, DirectiveMacro>();

/** Returns refused keys (taken or malformed). */
export function setInstalledMacros(macros: readonly Macro[]): string[] {
  INSTALLED_FENCE.clear();
  INSTALLED_DIRECTIVE.clear();
  const refused: string[] = [];
  for (const m of macros) {
    try {
      validateMacro(m);
    } catch {
      refused.push(String((m as { lang?: unknown; name?: unknown }).lang ?? (m as { name?: unknown }).name));
      continue;
    }
    if (m.capabilities === undefined || m.capabilities.length > 0) { refused.push(keyOf(m)); continue; }
    if (m.kind === "fence") {
      const k = m.lang.toLowerCase();
      if (FENCE_MACROS.has(k) || INSTALLED_FENCE.has(k)) { refused.push(keyOf(m)); continue; }
      INSTALLED_FENCE.set(k, m);
    } else {
      const k = m.name.toLowerCase();
      if (DIRECTIVE_MACROS.has(k) || INSTALLED_DIRECTIVE.has(k)) { refused.push(keyOf(m)); continue; }
      INSTALLED_DIRECTIVE.set(k, m);
    }
  }
  return refused;
}

function effective<M extends Macro>(m: M | undefined): M | undefined {
  if (!m) return undefined;
  const ext = MACRO_EXTENSION.get(keyOf(m));
  if (!ext || !disabledExtensions.has(ext) || !disabledFactory) return m;
  const k = keyOf(m);
  let p = disabledCache.get(k);
  if (!p) { p = disabledFactory(m, ext); disabledCache.set(k, p); }
  return p as M;
}

// Case-insensitive. Undefined is a plain code block.
export function findFenceMacro(lang: string): FenceMacro | undefined {
  const k = lang.toLowerCase();
  return effective(FENCE_MACROS.get(k)) ?? INSTALLED_FENCE.get(k);
}

// Undefined: the raw ::: stays text.
export function findDirectiveMacro(name: string): DirectiveMacro | undefined {
  const k = name.toLowerCase();
  return effective(DIRECTIVE_MACROS.get(k)) ?? INSTALLED_DIRECTIVE.get(k);
}

/** Takes the shared alignment setting? */
export function isDiagramFence(lang: string): boolean {
  return findFenceMacro(lang)?.diagram === true;
}

export function registeredFenceLangs(): string[] {
  return [...FENCE_MACROS.keys()];
}

export function registeredDirectiveNames(): string[] {
  return [...DIRECTIVE_MACROS.keys()];
}

// For the `/` palette. Disabled placeholders have no `slash`.
export function registeredMacros(): Macro[] {
  return [...FENCE_MACROS.values(), ...DIRECTIVE_MACROS.values()].map((m) => effective(m)!);
}
