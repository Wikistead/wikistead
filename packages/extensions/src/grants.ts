// What an admin has to grant again before an update may run. An update that adds a
// capability or adds/widens a domain waits for a fresh grant. Until then the old version keeps
// running with its old grant (Forge's rule). Narrowing needs nothing. One more reason:
// any change to what the extension tells AI assistants, because that text reaches assistants that act
// with members' permissions.

import { assistantTextChanged } from "./assistant-text.js";
import type { ExtensionManifest } from "./manifest.js";
import { wideningDomains } from "./domains.js";

export interface Grant {
  readonly capabilities: readonly string[];
  readonly domains: readonly string[];
}

export interface RegrantNeed {
  readonly addedCapabilities: string[];
  readonly addedDomains: string[];
  readonly assistantTextChanged: boolean;
}

/** `running` is the manifest the admin approved last: nothing runs without approval of its text. */
export function regrantNeeded(granted: Grant, running: ExtensionManifest, candidate: ExtensionManifest): RegrantNeed {
  return {
    addedCapabilities: candidate.capabilities.filter((c) => !granted.capabilities.includes(c)),
    addedDomains: wideningDomains(granted.domains, candidate.network?.connectDomains ?? []),
    assistantTextChanged: assistantTextChanged(running, candidate),
  };
}

export const needsRegrant = (n: RegrantNeed): boolean => n.addedCapabilities.length > 0 || n.addedDomains.length > 0 || n.assistantTextChanged;

/** The full grant a manifest asks for (v1 offers all-or-nothing). */
export function requestedGrant(m: ExtensionManifest): { capabilities: string[]; domains: string[] } {
  return { capabilities: [...m.capabilities], domains: [...(m.network?.connectDomains ?? [])].map((d) => d.trim().toLowerCase()) };
}
