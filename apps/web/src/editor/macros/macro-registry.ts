// Community macro registry: submission checks, index and static discovery site. It is Git-backed, and integrity
// rests on package signatures. All pure, shared by CI, site generator and tests.
//
// Community packages need an OSI-approved license (they are not bundled). Use vetSubmission, which
// verifies the signature and checks the same bytes.
import { verifyPackage, type MacroManifest, type SignedPackage, type TrustTier, type VerifyDeps, type VerifyResult } from "./macro-package-verify";

// Display metadata, unsigned, so it grants nothing.
export interface RegistryEntryMeta {
  readonly name: string;
  readonly description: string;
  readonly homepage?: string;
}

// What community macros may request. Only what the host actually brokers.
export const ALLOWED_CAPABILITIES: ReadonlySet<string> = new Set([
  "theme",
  "render-markdown", // host renders nested markdown
  "host-list", // host-resolved lists. Forces degrade fidelity.
  "design-tokens", // token vocabulary for colour/spacing
]);

// Accepted licenses (a curated SPDX subset).
export const OSI_LICENSES: ReadonlySet<string> = new Set([
  "MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "MPL-2.0",
  "GPL-2.0-only", "GPL-2.0-or-later", "GPL-3.0-only", "GPL-3.0-or-later",
  "LGPL-2.1-only", "LGPL-2.1-or-later", "LGPL-3.0-only", "LGPL-3.0-or-later",
  "AGPL-3.0-only", "AGPL-3.0-or-later", "EPL-2.0", "Unlicense", "Zlib",
]);

// Abuse guard. It is no security boundary.
export const MAX_MACRO_CONTENT_BYTES = 256 * 1024; // 256 KiB

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,63}$/; // registry id
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/; // semver 2.0

export type SubmissionResult = { ok: true } | { ok: false; errors: string[] };

// Checks manifest, metadata and size (not the signature), collecting every error. It never throws.
export function validateMacroSubmission(
  manifest: MacroManifest,
  meta: RegistryEntryMeta,
  content: string,
): SubmissionResult {
  const errors: string[] = [];
  if (!SLUG_RE.test(manifest.id)) errors.push(`invalid id "${manifest.id}" (expected a kebab slug)`);
  if (!SEMVER_RE.test(manifest.version)) errors.push(`invalid version "${manifest.version}" (expected semver)`);
  if (!manifest.license || !OSI_LICENSES.has(manifest.license)) {
    errors.push(`license "${manifest.license}" is not an OSI-approved id accepted for the community tier`);
  }
  if (!Array.isArray(manifest.capabilities)) {
    errors.push("capabilities must be an array");
  } else {
    for (const c of manifest.capabilities) if (!ALLOWED_CAPABILITIES.has(c)) errors.push(`capability "${c}" is outside the sandbox surface`);
  }
  // Bytes are counted.
  const size = new TextEncoder().encode(content).length;
  if (size > MAX_MACRO_CONTENT_BYTES) errors.push(`content is ${size} bytes, over the ${MAX_MACRO_CONTENT_BYTES}-byte cap`);
  if (!meta.name?.trim()) errors.push("name is required");
  if (!meta.description?.trim()) errors.push("description is required");
  // The site links it: http(s) only, no `javascript:`.
  if (meta.homepage != null) {
    let ok = false;
    try { const u = new URL(meta.homepage); ok = u.protocol === "https:" || u.protocol === "http:"; } catch { ok = false; }
    if (!ok) errors.push(`homepage must be an absolute http(s) URL`);
  }
  return errors.length ? { ok: false, errors } : { ok: true };
}

// CI entry point: verify the signed package, then validate the same bytes, so one payload can't be
// verified and another inspected.
export type VetResult =
  | { readonly ok: true; readonly tier: TrustTier }
  | { readonly ok: false; readonly stage: "verify"; readonly reason: Extract<VerifyResult, { ok: false }>["reason"] }
  | { readonly ok: false; readonly stage: "policy"; readonly errors: readonly string[] };

export function vetSubmission(pkg: SignedPackage, meta: RegistryEntryMeta, deps: VerifyDeps): VetResult {
  // Verify before any policy check.
  const verified = verifyPackage(pkg, deps);
  if (!verified.ok) return { ok: false, stage: "verify", reason: verified.reason };
  const policy = validateMacroSubmission(pkg.manifest, meta, pkg.content);
  if (!policy.ok) return { ok: false, stage: "policy", errors: policy.errors };
  return { ok: true, tier: verified.tier };
}

// ── Registry index ──────────────────────────────────────────────
// Index for the discovery site and marketplace. Trust is decided by signature at install, never by this index.

// One accepted version. `signatureKeyId` sets the trust tier.
export interface AcceptedVersion {
  readonly manifest: MacroManifest;
  readonly meta: RegistryEntryMeta;
  readonly signatureKeyId: string;
  readonly publishedAt: string; // set by CI
}

export interface RegistryIndexVersion {
  readonly version: string;
  readonly license: string;
  readonly capabilities: readonly string[];
  readonly contentHash: string;
  readonly signatureKeyId: string;
  readonly publishedAt: string;
}
export interface RegistryIndexEntry {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly homepage?: string;
  readonly latest: string; // highest non-revoked
  readonly versions: readonly RegistryIndexVersion[]; // newest first
}
export interface RegistryIndex {
  readonly formatVersion: 1;
  readonly macros: readonly RegistryIndexEntry[];
}

// Core semver only; >0 if a is newer.
function semverCmp(a: string, b: string): number {
  const pa = a.split(/[-+]/)[0]!.split(".").map(Number);
  const pb = b.split(/[-+]/)[0]!.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

// Group by id, drop revoked, newest first, display fields from latest. Sorted for reproducibility.
export function buildRegistryIndex(accepted: readonly AcceptedVersion[], revokedVersions: ReadonlySet<string> = new Set()): RegistryIndex {
  const byId = new Map<string, AcceptedVersion[]>();
  for (const a of accepted) {
    if (revokedVersions.has(`${a.manifest.id}@${a.manifest.version}`)) continue;
    (byId.get(a.manifest.id) ?? byId.set(a.manifest.id, []).get(a.manifest.id)!).push(a);
  }
  const macros: RegistryIndexEntry[] = [];
  for (const [id, versions] of [...byId.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    versions.sort((x, y) => semverCmp(y.manifest.version, x.manifest.version)); // newest first
    const latest = versions[0]!;
    macros.push({
      id,
      name: latest.meta.name,
      description: latest.meta.description,
      ...(latest.meta.homepage ? { homepage: latest.meta.homepage } : {}),
      latest: latest.manifest.version,
      versions: versions.map((v) => ({
        version: v.manifest.version, license: v.manifest.license, capabilities: v.manifest.capabilities,
        contentHash: v.manifest.contentHash, signatureKeyId: v.signatureKeyId, publishedAt: v.publishedAt,
      })),
    });
  }
  return { formatVersion: 1, macros };
}

// ── Discovery site (static HTML) ─────────────────────────────────────────────
// Read-only. Installing happens in the admin console. Everything is escaped and the homepage
// re-validated, since the index file may be hand-edited.
export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function safeHref(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? url : undefined;
  } catch {
    return undefined;
  }
}

function renderEntry(e: RegistryIndexEntry): string {
  const latest = e.versions.find((v) => v.version === e.latest) ?? e.versions[0];
  const href = safeHref(e.homepage);
  const caps = latest?.capabilities ?? [];
  return [
    `<article class="macro" id="${escapeHtml(e.id)}">`,
    `<h2>${escapeHtml(e.name)} <span class="id">${escapeHtml(e.id)}</span></h2>`,
    `<p class="description">${escapeHtml(e.description)}</p>`,
    // Prominent: copyleft OSI licenses are accepted.
    `<p class="meta">v${escapeHtml(e.latest)} · license <strong>${escapeHtml(latest?.license ?? "unknown")}</strong></p>`,
    // Shown even when empty.
    `<p class="capabilities">capabilities: ${caps.length ? caps.map((c) => `<code>${escapeHtml(c)}</code>`).join(", ") : "<em>none</em>"}</p>`,
    href ? `<p class="homepage"><a href="${escapeHtml(href)}" rel="noopener noreferrer nofollow">${escapeHtml(href)}</a></p>` : "",
    `<p class="install">Install from your workspace admin console using the id <code>${escapeHtml(e.id)}</code>.</p>`,
    `<details><summary>${e.versions.length} version(s)</summary><ul>`,
    ...e.versions.map((v) => `<li><code>${escapeHtml(v.version)}</code>, ${escapeHtml(v.publishedAt)}, sha <code>${escapeHtml(v.contentHash)}</code>, key <code>${escapeHtml(v.signatureKeyId)}</code></li>`),
    `</ul></details>`,
    `</article>`,
  ].filter(Boolean).join("\n");
}

/** Discovery site index: deterministic, self-contained HTML. */
export function renderRegistrySiteHtml(index: RegistryIndex, opts: { title?: string } = {}): string {
  const title = escapeHtml(opts.title ?? "Macro registry");
  const body = index.macros.length
    ? index.macros.map(renderEntry).join("\n")
    : "<p>No macros published yet.</p>";
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${title}</title></head>`,
    `<body><h1>${title}</h1>`,
    "<p>Community macros are author-signed and installed from your workspace admin console. This site only lists what the registry contains; it distributes nothing and installs nothing.</p>",
    body,
    "</body></html>",
  ].join("\n");
}
