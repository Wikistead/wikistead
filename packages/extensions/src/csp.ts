// CSP for the extension frame. Only `connect-src` varies, and it is built from the admin's grant
// (extension_installs.granted_domains), not from the manifest. Granted entries are re-validated. One
// invalid entry yields 'none' rather than a wider list.

import { validateConnectDomain } from "./domains.js";

/** The `connect-src` source list for a granted domain list: https and wss for each host, or 'none'. */
export function connectSrcFor(grantedDomains: readonly string[]): string {
  const sources: string[] = [];
  for (const d of grantedDomains) {
    const r = validateConnectDomain(d);
    if (!r.ok) return "'none'";
    sources.push(`https://${r.domain}`, `wss://${r.domain}`);
  }
  return sources.length ? sources.join(" ") : "'none'";
}

export function extensionFrameCsp(grantedDomains: readonly string[]): string {
  return [
    "default-src 'none'",
    "script-src 'unsafe-eval' 'self' blob:",
    "style-src 'unsafe-inline'",
    "img-src data: blob:",
    `connect-src ${connectSrcFor(grantedDomains)}`,
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

/** The frame's sandbox flags: scripts only. Never `allow-same-origin`. */
export const EXTENSION_FRAME_SANDBOX = "allow-scripts";
