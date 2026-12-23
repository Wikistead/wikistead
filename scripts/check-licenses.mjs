#!/usr/bin/env node
// Fails on any production dependency whose license is not on the permissive allowlist. Uses
// `pnpm licenses list`, which understands pnpm's symlinked store.
import { execSync } from "node:child_process";

const ALLOW = new Set([
  "MIT",
  "MIT-0", // MIT No Attribution: like 0BSD / CC0-1.0 / Unlicense, not copyleft.
  "MIT OR X11",
  "ISC",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "0BSD",
  "Unlicense",
  "CC0-1.0",
  "MPL-2.0",
  "BlueOak-1.0.0",
  "Python-2.0",
  // The PSF part of the Python-2.0 license stack, which is permissive. Used by argparse@3 (via mammoth).
  "PSF-2.0",
  // Permissive, BSD/MIT-class. Used by pako (MIT AND Zlib) via @excalidraw/excalidraw.
  "Zlib",
]);

// Our own workspace packages are skipped: the check covers third-party dependencies.
const isWorkspacePkg = (name) => name === "wikistead" || name.startsWith("@wikistead/");

// Overrides for packages whose metadata is wrong or missing but whose bundled LICENSE file is
// permissive. Keyed by exact name@version so a version bump forces a re-check.
const OVERRIDES = {
  // package.json has no `license` field. The bundled file is the MIT license. Used by mermaid.
  "khroma@2.1.0": { license: "MIT", reason: "package.json omits license; bundled LICENSE file is verbatim MIT (verified 2026-06-25)" },
  // package.json says only "BSD", but the bundled LICENSE is BSD-2-Clause. Used by mammoth. A bare "BSD"
  // is not added to ALLOW because it does not say which BSD license applies.
  "duck@0.1.12": { license: "BSD-2-Clause", reason: "package.json says only \"BSD\"; bundled LICENSE file is verbatim BSD-2-Clause (verified 2026-12-21)" },
};

// SPDX expressions: `OR` passes if any alternative is allowed (we elect the permissive one), `AND`
// needs all operands. Parentheses are flattened, since no dependency mixes OR/AND under nesting.
function andAllowed(expr) {
  const parts = expr.split(/\bAND\b/i).map((p) => p.trim()).filter(Boolean);
  return parts.length > 0 && parts.every((p) => ALLOW.has(p));
}
function exprAllowed(raw) {
  if (!raw) return false;
  if (ALLOW.has(raw)) return true; // exact (covers entries like "MIT OR X11")
  const s = raw.replace(/[()]/g, " ").trim();
  if (/\bOR\b/i.test(s)) return s.split(/\bOR\b/i).some((branch) => andAllowed(branch));
  return andAllowed(s);
}

// An override applies only when it covers every version of the package in the tree. pnpm reports
// all versions in one row, and an unverified version must not pass on another version's override.
function effectiveLicense(name, versions, license, overrides = OVERRIDES) {
  if (versions.length === 0) return license;
  const found = versions.map((v) => overrides[`${name}@${v}`]);
  if (found.every(Boolean) && found.every((o) => o.license === found[0].license)) return found[0].license;
  return license;
}

// OFL-1.1 permits bundling the font with any software and governs only the font files, so it is
// allowed for font packages only, never for code.
const FONT_LICENSE_ALLOW = new Set(["OFL-1.1"]);
const isFontPkg = (name) => name.startsWith("@fontsource/") || name.startsWith("@fontsource-variable/");

// A run that could not read the dependencies, or checked none, fails.
let raw;
try {
  raw = execSync("pnpm licenses list --prod --json", {
    encoding: "utf8",
    // Keep stderr so a tooling failure can be told apart from a clean tree.
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  });
} catch (err) {
  const reason = (err.stderr?.toString() || err.message || "").trim();
  console.error("license:check FAILED — could not read the dependency licenses, so nothing was checked.");
  console.error(`  ${reason.split("\n")[0] || "pnpm licenses list did not answer"}`);
  console.error("\nNothing was checked against the license allowlist. Fix the tooling, then re-run.");
  process.exit(1);
}

if (!raw.trim()) {
  // The repository has production dependencies, so an empty answer is a broken read.
  console.error("license:check FAILED — `pnpm licenses list` answered with nothing.");
  console.error("Nothing was checked.");
  process.exit(1);
}

let byLicense;
try {
  byLicense = JSON.parse(raw);
} catch (err) {
  console.error(`license:check FAILED — the dependency list was not JSON (${err.message}).`);
  console.error("Nothing was checked.");
  process.exit(1);
}
const violations = [];
let judged = 0;
let skippedOwn = 0;
for (const [license, pkgs] of Object.entries(byLicense)) {
  for (const pkg of pkgs) {
    if (isWorkspacePkg(pkg.name)) { skippedOwn += 1; continue; }
    judged += 1;
    const versions = pkg.versions || [];
    const effective = effectiveLicense(pkg.name, versions, license);
    if (exprAllowed(effective)) continue;
    if (FONT_LICENSE_ALLOW.has(effective) && isFontPkg(pkg.name)) continue;
    violations.push({ name: pkg.name, versions: versions.join(", "), license });
  }
}

if (violations.length > 0) {
  console.error("license:check FAILED — non-permissive licenses found:");
  for (const v of violations) {
    console.error(`  ✗ ${v.name}@${v.versions} — ${v.license}`);
  }
  console.error(`\nAllowlist: ${[...ALLOW].join(", ")}`);
  console.error("Add a permissive replacement, or get explicit approval before allowlisting.");
  process.exit(1);
}

// `pnpm` can return a valid `{}`, or only our own packages. Both would otherwise pass having checked nothing.
if (judged === 0) {
  console.error("license:check FAILED — the scan judged 0 dependencies.");
  console.error(`  ${Object.keys(byLicense).length} license group(s) read; ${skippedOwn} package(s) skipped as our own.`);
  console.error("\nDual licensing requires every production dependency to be checked; none were.");
  process.exit(1);
}

const licenses = Object.keys(byLicense).filter((l) => ALLOW.has(l));
console.log(
  `license:check OK — ${judged} production dependencies judged, all permissive (${licenses.join(", ")}).`,
);
