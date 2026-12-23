// A workspace's active extensions (bundled and installed, filtered by what is enabled) and the
// HTML registry built from them. The MCP reference is in syntax-reference.ts.

import {
  builtinMacroRegistry,
  html,
  MCP_SYNTAX_MANIFEST,
  unsafeHtml,
  type MacroHtmlDescriptor,
  type MacroHtmlRegistry,
  type SafeHtml,
} from "@wikistead/macro-render";
import { BUNDLED_EXTENSIONS, type BundledExtension } from "./bundled/index.js";
import { macroNamesOf, type DeclarativeTemplate, type ExtensionManifest, type MacroContribution } from "./manifest.js";

/** One installed (third-party or workspace-made) extension, as the server stores it. */
export interface InstalledExtension {
  readonly installId: string;
  readonly manifest: ExtensionManifest;
  readonly enabled: boolean;
  /** Central revocation of this version or of its signing key. */
  readonly revoked: boolean;
  readonly grantedCapabilities: readonly string[];
  readonly grantedDomains: readonly string[];
}

/** What a workspace has switched: bundled extensions turned off, and its installs. */
export interface WorkspaceExtensionState {
  readonly disabledBundled: ReadonlySet<string>;
  readonly installed: readonly InstalledExtension[];
}

export type ActiveExtension =
  | { readonly origin: "bundled"; readonly manifest: ExtensionManifest; readonly bundled: BundledExtension }
  | { readonly origin: "installed"; readonly manifest: ExtensionManifest; readonly install: InstalledExtension };

export const EMPTY_STATE: WorkspaceExtensionState = { disabledBundled: new Set(), installed: [] };

/**
 * `canRunExtension`: a bundled extension needs its switch on, and an installed one must be enabled and not revoked. (A
 * signature is verified when the version is installed, and a revoked key or version is reported
 * through `revoked`.) Unknown ids never run.
 */
export function canRunExtension(state: WorkspaceExtensionState, id: string, bundled: readonly BundledExtension[] = BUNDLED_EXTENSIONS): boolean {
  if (bundled.some((b) => b.manifest.id === id)) return !state.disabledBundled.has(id);
  const inst = state.installed.find((i) => i.manifest.id === id);
  return !!inst && inst.enabled && !inst.revoked;
}

/** Macro names the platform itself owns: the core macros and every bundled extension's macros. */
export function reservedMacroNames(bundled: readonly BundledExtension[] = BUNDLED_EXTENSIONS): Set<string> {
  return new Set([...MCP_SYNTAX_MANIFEST.flatMap((e) => e.names), ...bundled.flatMap((b) => macroNamesOf(b.manifest))]);
}

/**
 * The extensions that run in this workspace. Bundled first, then installs in the order given. A macro
 * name already claimed (by the core, a bundled extension, or an earlier install) is not handed to a
 * later install. Installing such a package is refused anyway, so this guards against stale rows.
 */
export function activeExtensions(state: WorkspaceExtensionState, bundled: readonly BundledExtension[] = BUNDLED_EXTENSIONS): ActiveExtension[] {
  const out: ActiveExtension[] = [];
  const claimed = new Set(MCP_SYNTAX_MANIFEST.flatMap((e) => e.names));
  for (const b of bundled) {
    for (const n of macroNamesOf(b.manifest)) claimed.add(n);
    if (!state.disabledBundled.has(b.manifest.id)) out.push({ origin: "bundled", manifest: b.manifest, bundled: b });
  }
  for (const inst of state.installed) {
    if (!canRunExtension(state, inst.manifest.id, bundled)) continue;
    const names = macroNamesOf(inst.manifest);
    if (names.some((n) => claimed.has(n))) continue;
    names.forEach((n) => claimed.add(n));
    out.push({ origin: "installed", manifest: inst.manifest, install: inst });
  }
  return out;
}

function declarativeRender(t: DeclarativeTemplate, extId: string): (body: string) => SafeHtml {
  // Element and class were validated and are still escaped, as is the body.
  const cls = `wks-ext ${extId.replace(/[^a-z0-9-]/g, "-")}${t.className ? ` ${t.className}` : ""}`;
  const tag = unsafeHtml(t.element === "div" ? "div" : t.element === "figure" ? "figure" : "pre");
  return (body) => html`<${tag} class="${cls}">${body}</${tag}>`;
}

function descriptorFor(a: ActiveExtension, m: MacroContribution, name: string): MacroHtmlDescriptor | undefined {
  if ("bundled" in m.html) return a.origin === "bundled" ? a.bundled.html[name] : undefined;
  if ("declarative" in m.html) return { exportFidelity: m.exportFidelity, htmlRender: declarativeRender(m.html.declarative, a.manifest.id) };
  return undefined; // `none`: the renderer shows the source as an ordinary code block
}

/**
 * The published-HTML registry for a workspace: the core macros, then the active extensions. A macro
 * whose extension is off, uninstalled or revoked is absent, so its source renders as a plain code block.
 */
export function workspaceHtmlRegistry(active: readonly ActiveExtension[], base: MacroHtmlRegistry = builtinMacroRegistry()): MacroHtmlRegistry {
  const fence = new Map<string, MacroHtmlDescriptor>();
  const directive = new Map<string, MacroHtmlDescriptor>();
  for (const a of active) {
    for (const m of a.manifest.contributes.macros ?? []) {
      for (const raw of m.names) {
        const name = raw.toLowerCase();
        const d = descriptorFor(a, m, name);
        if (d) (m.kind === "fence" ? fence : directive).set(name, d);
      }
    }
  }
  return {
    fence: (lang) => base.fence(lang) ?? fence.get(lang.toLowerCase()),
    directive: (name) => base.directive(name) ?? directive.get(name.toLowerCase()),
  };
}
