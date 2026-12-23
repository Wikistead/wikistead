// Network allowlist entries an extension declares and an admin grants. An entry is a host,
// optionally with a port and one leading wildcard label. The host adds the scheme, so `http:` and
// plain `ws:` cannot be requested. Entries are validated on install, on grant and when the CSP is built.
//
// This does not protect against DNS rebinding. That is left to the browser.

import { getPublicSuffix } from "tldts";

export interface DomainCheckOptions {
  /**
   * Hosts the tenant owns that an extension must never be granted: the workspace's app host and its
   * user-content host. A match on the host itself or anything under it is refused.
   */
  readonly reservedHosts?: readonly string[];
}

export type DomainCheck = { ok: true; domain: string } | { ok: false; reason: string };

const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RESERVED_SUFFIXES = ["localhost", "local", "internal", "home.arpa"];

interface Parsed { wildcard: boolean; host: string; port: string | null }

function parse(entry: string): Parsed | string {
  let rest = entry;
  if (rest.includes("://")) return "must be a host name without a scheme (https is added by the host)";
  if (/[/?#@\\\s[\]]/.test(rest)) return "must be a bare host name: no path, query, user, brackets or spaces";
  let port: string | null = null;
  const colon = rest.lastIndexOf(":");
  if (colon !== -1) {
    port = rest.slice(colon + 1);
    rest = rest.slice(0, colon);
    if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) return "has an invalid port";
    if (rest.includes(":")) return "must not be an IP address";
  }
  let wildcard = false;
  if (rest.startsWith("*.")) { wildcard = true; rest = rest.slice(2); }
  if (rest.includes("*")) return "may use only one wildcard, as the leftmost label (*.example.com)";
  return { wildcard, host: rest, port };
}

const underOrEqual = (host: string, base: string) => host === base || host.endsWith(`.${base}`);

/** Validate and normalise one `connectDomains` entry. */
export function validateConnectDomain(raw: unknown, opts: DomainCheckOptions = {}): DomainCheck {
  if (typeof raw !== "string") return { ok: false, reason: "must be a string" };
  const entry = raw.trim().toLowerCase();
  if (entry === "" || entry.length > 253) return { ok: false, reason: "must be a host name of 1 to 253 characters" };
  if (entry === "*") return { ok: false, reason: "must not allow every domain" };
  const p = parse(entry);
  if (typeof p === "string") return { ok: false, reason: p };
  const labels = p.host.split(".");
  if (labels.length < 2) return { ok: false, reason: p.wildcard ? "must not cover a whole public suffix" : "must have at least two labels (no single-label hosts)" };
  if (!labels.every((l) => LABEL_RE.test(l))) return { ok: false, reason: "is not a valid host name" };
  // Every label numeric = an IPv4 literal (also catches dotted-decimal forms like 127.1).
  if (labels.every((l) => /^\d+$/.test(l)) || /^\d+$/.test(labels[labels.length - 1]!)) return { ok: false, reason: "must not be an IP address" };
  if (RESERVED_SUFFIXES.some((s) => underOrEqual(p.host, s))) return { ok: false, reason: "must not be a local or internal name" };
  for (const r of opts.reservedHosts ?? []) {
    const base = r.trim().toLowerCase().replace(/:\d+$/, "");
    if (base && (underOrEqual(p.host, base) || (p.wildcard && underOrEqual(base, p.host)))) return { ok: false, reason: "must not be this workspace's own address" };
  }
  // The Public Suffix List, private section included: `*.com`, `*.co.jp` and `*.github.io` all cover
  // names owned by unrelated parties, and a bare public suffix is never one party's host either.
  const suffix = getPublicSuffix(p.host, { allowPrivateDomains: true });
  if (!suffix || suffix === p.host) return { ok: false, reason: p.wildcard ? "must not cover a whole public suffix" : "must not be a public suffix" };
  return { ok: true, domain: `${p.wildcard ? "*." : ""}${p.host}${p.port ? `:${p.port}` : ""}` };
}

/** Does `granted` already allow everything `requested` allows? (Both assumed valid.) */
export function domainCovers(granted: string, requested: string): boolean {
  const g = parse(granted);
  const r = parse(requested);
  if (typeof g === "string" || typeof r === "string") return false;
  if (g.port !== r.port) return false;
  if (!g.wildcard) return !r.wildcard && g.host === r.host;
  // `*.b` covers `x.b`, `*.x.b`, and nothing at `b` itself.
  return r.host.endsWith(`.${g.host}`) || (r.wildcard && r.host === g.host);
}

/**
 * "Re-grant on widening": the requested entries that the granted list does not already
 * cover. Non-empty means an admin must grant again. Narrowing returns an empty list.
 */
export function wideningDomains(granted: readonly string[], requested: readonly string[]): string[] {
  return requested.filter((r) => !granted.some((g) => domainCovers(g, r)));
}
