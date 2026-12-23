// Extension manifest type and validator, used by both web and server. Installed manifests come
// from uploaded packages, so every field is checked at runtime.

import { MACRO_SYNTAX_LIMITS, MAX_MACROS_PER_EXTENSION, syntaxShapeErrors, type MacroSyntax } from "./assistant-text.js";
import { validateConnectDomain, type DomainCheckOptions } from "./domains.js";

/** Host services a macro may ask for (marketplace-grantable subset, never `host-embed`). */
export const HOST_CAPABILITIES = ["theme", "render-markdown", "host-list", "design-tokens"] as const;
/** Data capabilities. Declarable and grantable, with the data route itself implemented separately. */
export const KB_CAPABILITIES = ["kb.tree", "kb.content", "kb.links", "kb.search", "kb.people"] as const;
export type Capability = (typeof HOST_CAPABILITIES)[number] | (typeof KB_CAPABILITIES)[number];
const KNOWN_CAPABILITIES: ReadonlySet<string> = new Set<string>([...HOST_CAPABILITIES, ...KB_CAPABILITIES]);

/**
 * What an installed macro may put in published HTML. The host fills it with the escaped source.
 * No extension code runs on the server.
 */
export interface DeclarativeTemplate {
  readonly element: "pre" | "div" | "figure";
  readonly className?: string;
  readonly content: "source";
}

export interface MacroTierDecl {
  readonly levels: readonly { readonly id: string; readonly layer: "commonmark" | "gfm" | "directive" }[];
}

export interface MacroContribution {
  readonly kind: "fence" | "directive";
  readonly names: readonly string[];
  readonly exportFidelity: "preserve" | "degrade";
  readonly tier?: MacroTierDecl;
  /** What AI assistants are told about this macro. */
  readonly syntax: MacroSyntax;
  readonly html: { readonly declarative: DeclarativeTemplate } | { readonly none: true } | { readonly bundled: true };
  readonly liveRender: "frame" | "in-process";
  readonly richEdit?: "frame" | "in-process";
}

export interface ImporterContribution {
  readonly id: string;
  readonly label: string;
  readonly accepts: { readonly extensions: readonly string[]; readonly mimeTypes: readonly string[] };
  readonly maxBytes: number;
}

export interface ExtensionManifest {
  readonly id: string;
  readonly version: string;
  readonly name: string;
  readonly description: string;
  readonly author: string;
  readonly license: string;
  readonly apiVersion: 1;
  readonly capabilities: readonly Capability[];
  readonly network?: { readonly connectDomains: readonly string[] };
  readonly contributes: {
    readonly macros?: readonly MacroContribution[];
    readonly importers?: readonly ImporterContribution[];
  };
}

/** Where a manifest comes from decides what it may claim. */
export type ManifestOrigin = "bundled" | "installed";

export interface ValidateOptions extends DomainCheckOptions {
  readonly origin: ManifestOrigin;
  /** The host's import cap. An importer may not ask for more. */
  readonly importMaxBytes: number;
}

export type ValidateResult = { ok: true; manifest: ExtensionManifest } | { ok: false; errors: string[] };

export const EXTENSION_ID_RE = /^[a-z][a-z0-9-]{0,62}(\.[a-z0-9][a-z0-9-]{0,62}){2,}$/;
const SEMVER_RE = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(-[0-9A-Za-z.-]{1,64})?$/;
// Same single-token rule the editor registry applies to fence langs and directive names.
export const MACRO_NAME_RE = /^[a-z0-9_+-]{1,64}$/;
const CLASS_RE = /^[a-z][a-z0-9-]{0,63}( [a-z][a-z0-9-]{0,63}){0,3}$/;
const FILE_EXT_RE = /^\.[a-z0-9]{1,16}$/;
const MIME_RE = /^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,127}$/;
// Other contribution types are rejected outright and never partly honoured.
const SUPPORTED_CONTRIBUTIONS = new Set(["macros", "importers"]);
// Characters that would be invisible on the approval screen (controls, bidi and zero-width format
// characters, tag characters, private use, lone surrogates, default-ignorables). An admin must be
// able to see everything they approve.
const INVISIBLE_RE = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/u;
// The emoji presentation selector is ignorable too, but it is part of ordinary emoji.
const EMOJI_VS_RE = /\uFE0F/g;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function text(errors: string[], v: unknown, field: string, max: number, opts: { multiline?: boolean } = {}): string {
  if (typeof v !== "string" || v.trim() === "") { errors.push(`${field} is required`); return ""; }
  if (v.length > max) errors.push(`${field} must be at most ${max} characters`);
  const probe = (opts.multiline ? v.replace(/\n/g, "") : v).replace(EMOJI_VS_RE, "");
  if (INVISIBLE_RE.test(probe)) errors.push(`${field} must not contain control or invisible characters`);
  return v;
}

function onlyKeys(errors: string[], o: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) errors.push(`${where}: unknown field "${k}"`);
}

function validateMacro(errors: string[], raw: unknown, i: number, origin: ManifestOrigin): void {
  const at = `contributes.macros[${i}]`;
  if (!isObj(raw)) { errors.push(`${at} must be an object`); return; }
  onlyKeys(errors, raw, ["kind", "names", "exportFidelity", "tier", "syntax", "html", "liveRender", "richEdit"], at);
  if (raw.kind !== "fence" && raw.kind !== "directive") errors.push(`${at}.kind must be "fence" or "directive"`);
  if (!Array.isArray(raw.names) || raw.names.length === 0 || raw.names.length > 16) errors.push(`${at}.names must list 1 to 16 names`);
  else for (const n of raw.names) if (typeof n !== "string" || !MACRO_NAME_RE.test(n)) errors.push(`${at}.names: invalid name ${JSON.stringify(n)}`);
  // Required so every macro states whether its export loses information.
  if (raw.exportFidelity !== "preserve" && raw.exportFidelity !== "degrade") errors.push(`${at}.exportFidelity must be "preserve" or "degrade"`);
  if (!isObj(raw.syntax)) errors.push(`${at}.syntax is required`);
  else {
    const s = raw.syntax;
    onlyKeys(errors, s, Object.keys(MACRO_SYNTAX_LIMITS), `${at}.syntax`);
    const before = errors.length;
    for (const f of ["summary", "whenToUse", "bodyFormat", "example"] as const) {
      text(errors, s[f], `${at}.syntax.${f}`, MACRO_SYNTAX_LIMITS[f], { multiline: f === "bodyFormat" || f === "example" });
    }
    if (errors.length === before && (raw.kind === "fence" || raw.kind === "directive") && Array.isArray(raw.names)) {
      const names = raw.names.filter((n): n is string => typeof n === "string");
      errors.push(...syntaxShapeErrors(s as unknown as MacroSyntax, raw.kind, names, `${at}.syntax`));
    }
  }
  if (raw.tier !== undefined) {
    const levels = isObj(raw.tier) ? raw.tier.levels : undefined;
    if (!Array.isArray(levels) || levels.length === 0 || levels.length > 8) errors.push(`${at}.tier.levels must list 1 to 8 levels`);
    else for (const l of levels) {
      if (!isObj(l) || typeof l.id !== "string" || !MACRO_NAME_RE.test(l.id) || !["commonmark", "gfm", "directive"].includes(l.layer as string)) {
        errors.push(`${at}.tier.levels: invalid level`);
      }
    }
  }
  const html = raw.html;
  if (!isObj(html)) errors.push(`${at}.html is required`);
  else if ("bundled" in html) {
    // Only our own code renders HTML in process.
    if (origin !== "bundled" || html.bundled !== true) errors.push(`${at}.html: only a bundled extension renders its own HTML`);
  } else if ("none" in html) {
    if (html.none !== true) errors.push(`${at}.html.none must be true`);
  } else if ("declarative" in html) {
    const t = html.declarative;
    if (!isObj(t)) errors.push(`${at}.html.declarative must be an object`);
    else {
      onlyKeys(errors, t, ["element", "className", "content"], `${at}.html.declarative`);
      if (!["pre", "div", "figure"].includes(t.element as string)) errors.push(`${at}.html.declarative.element must be pre, div or figure`);
      if (t.className !== undefined && (typeof t.className !== "string" || !CLASS_RE.test(t.className))) errors.push(`${at}.html.declarative.className is not a plain class list`);
      if (t.content !== "source") errors.push(`${at}.html.declarative.content must be "source"`);
    }
  } else errors.push(`${at}.html must be declarative, none or bundled`);
  // Installed code never runs in the app's own document.
  for (const f of ["liveRender", "richEdit"] as const) {
    const v = raw[f];
    if (v === undefined && f === "richEdit") continue;
    if (v !== "frame" && v !== "in-process") errors.push(`${at}.${f} must be "frame" or "in-process"`);
    else if (v === "in-process" && origin !== "bundled") errors.push(`${at}.${f}: an installed extension always runs in a frame`);
  }
}

function validateImporter(errors: string[], raw: unknown, i: number, importMaxBytes: number): void {
  const at = `contributes.importers[${i}]`;
  if (!isObj(raw)) { errors.push(`${at} must be an object`); return; }
  onlyKeys(errors, raw, ["id", "label", "accepts", "maxBytes"], at);
  if (typeof raw.id !== "string" || !MACRO_NAME_RE.test(raw.id)) errors.push(`${at}.id is invalid`);
  text(errors, raw.label, `${at}.label`, 80);
  const acc = raw.accepts;
  if (!isObj(acc) || !Array.isArray(acc.extensions) || !Array.isArray(acc.mimeTypes)) errors.push(`${at}.accepts needs extensions and mimeTypes`);
  else {
    if (acc.extensions.length + acc.mimeTypes.length === 0) errors.push(`${at}.accepts must name at least one file type`);
    for (const e of acc.extensions) if (typeof e !== "string" || !FILE_EXT_RE.test(e)) errors.push(`${at}.accepts.extensions: invalid ${JSON.stringify(e)}`);
    for (const m of acc.mimeTypes) if (typeof m !== "string" || !MIME_RE.test(m)) errors.push(`${at}.accepts.mimeTypes: invalid ${JSON.stringify(m)}`);
  }
  if (typeof raw.maxBytes !== "number" || !Number.isInteger(raw.maxBytes) || raw.maxBytes <= 0) errors.push(`${at}.maxBytes must be a positive integer`);
  else if (raw.maxBytes > importMaxBytes) errors.push(`${at}.maxBytes must not exceed the host's import cap (${importMaxBytes})`);
}

/** Validate a manifest. Returns every problem at once so an author fixes them in one pass. */
export function validateManifest(raw: unknown, opts: ValidateOptions): ValidateResult {
  const errors: string[] = [];
  if (!isObj(raw)) return { ok: false, errors: ["manifest must be an object"] };
  onlyKeys(errors, raw, ["id", "version", "name", "description", "author", "license", "apiVersion", "capabilities", "network", "contributes"], "manifest");
  if (typeof raw.id !== "string" || raw.id.length > 128 || !EXTENSION_ID_RE.test(raw.id)) errors.push("id must be a reverse-DNS name such as com.example.diagrams");
  if (typeof raw.version !== "string" || !SEMVER_RE.test(raw.version)) errors.push("version must be a semantic version such as 1.2.3");
  text(errors, raw.name, "name", 80);
  text(errors, raw.description, "description", 500);
  text(errors, raw.author, "author", 120);
  text(errors, raw.license, "license", 64);
  if (raw.apiVersion !== 1) errors.push("apiVersion must be 1");
  if (!Array.isArray(raw.capabilities)) errors.push("capabilities must be a list (empty for none)");
  else {
    const seen = new Set<string>();
    for (const c of raw.capabilities) {
      if (typeof c !== "string" || !KNOWN_CAPABILITIES.has(c)) errors.push(`capability ${JSON.stringify(c)} is not offered by the host`);
      else if (seen.has(c)) errors.push(`capability ${c} is listed twice`);
      else seen.add(c);
    }
  }
  if (raw.network !== undefined) {
    const net = raw.network;
    if (!isObj(net) || !Array.isArray(net.connectDomains)) errors.push("network.connectDomains must be a list");
    else {
      onlyKeys(errors, net, ["connectDomains"], "network");
      if (net.connectDomains.length > 32) errors.push("network.connectDomains may list at most 32 domains");
      const seen = new Set<string>();
      for (const d of net.connectDomains) {
        const r = validateConnectDomain(d, opts);
        if (!r.ok) errors.push(`network.connectDomains: ${JSON.stringify(d)} ${r.reason}`);
        else if (seen.has(r.domain)) errors.push(`network.connectDomains: ${r.domain} is listed twice`);
        else seen.add(r.domain);
      }
    }
  }
  const c = raw.contributes;
  if (!isObj(c)) errors.push("contributes is required");
  else {
    for (const k of Object.keys(c)) if (!SUPPORTED_CONTRIBUTIONS.has(k)) errors.push(`contributes.${k} is not supported in this version`);
    const macros = c.macros ?? [];
    const importers = c.importers ?? [];
    if (!Array.isArray(macros)) errors.push("contributes.macros must be a list");
    else {
      if (macros.length > MAX_MACROS_PER_EXTENSION) errors.push(`contributes.macros may list at most ${MAX_MACROS_PER_EXTENSION} macros`);
      macros.slice(0, MAX_MACROS_PER_EXTENSION).forEach((m, i) => validateMacro(errors, m, i, opts.origin));
      const names = macros.flatMap((m) => (isObj(m) && Array.isArray(m.names) ? m.names : []));
      if (new Set(names).size !== names.length) errors.push("contributes.macros: a name is claimed twice");
    }
    if (!Array.isArray(importers)) errors.push("contributes.importers must be a list");
    else importers.forEach((im, i) => validateImporter(errors, im, i, opts.importMaxBytes));
    if (Array.isArray(macros) && Array.isArray(importers) && macros.length + importers.length === 0) errors.push("contributes must offer at least one macro or importer");
  }
  return errors.length ? { ok: false, errors } : { ok: true, manifest: raw as unknown as ExtensionManifest };
}

/** All macro names an extension claims (fence langs and directive names, lower-cased). */
export function macroNamesOf(m: ExtensionManifest): string[] {
  return (m.contributes.macros ?? []).flatMap((c) => c.names.map((n) => n.toLowerCase()));
}
