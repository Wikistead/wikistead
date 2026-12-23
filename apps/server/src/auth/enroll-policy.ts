// Decides who may auto-enrol on login (the seat cap decides how many). IdP claims are never trusted
// unverified: `verifiedDomains` holds only DNS-verified domains, so claiming another company's domain
// admits nobody, and `groups` must already be normalised by coerceGroups.

export type EnrollPolicy = "open" | "domain" | "groups" | "invite_only";

export const ENROLL_POLICIES: readonly EnrollPolicy[] = ["open", "domain", "groups", "invite_only"];

export function isEnrollPolicy(v: unknown): v is EnrollPolicy {
  return typeof v === "string" && (ENROLL_POLICIES as readonly string[]).includes(v);
}

// The lower-cased domain of an email claim, or null unless it has exactly one `@` and a non-empty domain.
export function emailDomain(email: string | undefined | null): string | null {
  if (!email) return null;
  const at = email.indexOf("@");
  if (at < 0 || email.indexOf("@", at + 1) >= 0) return null; // no @, or more than one
  const domain = email.slice(at + 1).trim().toLowerCase();
  return domain && !domain.includes(" ") ? domain : null;
}

export interface EnrollInput {
  policy: EnrollPolicy;
  /** JWT email claim (untrusted). Only used by the `domain` policy, and only against verified domains. */
  email?: string | null;
  /**
   * The IdP's `email_verified` claim (see coerceEmailVerified). The `domain` policy requires exactly `true`,
   * so an unverified address on a verified domain cannot enrol.
   */
  emailVerified?: boolean | null;
  /** Groups claim already normalised via coerceGroups. Never the raw claim. */
  groups: readonly string[];
  /** Domains the tenant proved ownership of (DNS TXT). An un-verified domain is absent here. */
  verifiedDomains: readonly string[];
  /** The tenant's group allow-list for the `groups` policy. */
  allowedGroups: readonly string[];
}

// Whether a successful login should auto-enrol this principal. The caller applies the seat cap.
export function enrollEligible(input: EnrollInput): boolean {
  switch (input.policy) {
    case "open":
      return true; // any successful login, though the seat cap still applies
    case "invite_only":
      return false; // only accepting an invite enrols
    case "domain": {
      // The address must be verified by the IdP; unknown counts as unverified.
      if (input.emailVerified !== true) return false;
      const domain = emailDomain(input.email);
      const verified = new Set(input.verifiedDomains.map((d) => d.trim().toLowerCase()).filter(Boolean));
      return !!domain && verified.has(domain);
    }
    case "groups": {
      // Case-insensitive intersection with the allow-list.
      const allowed = new Set(input.allowedGroups.map((g) => g.trim().toLowerCase()).filter(Boolean));
      return input.groups.some((g) => allowed.has(g.trim().toLowerCase()));
    }
  }
}
