// Shared domain types. Source of truth for cross-service contracts.

/** A capability a principal may hold on a resource (ReBAC, evaluated by OpenFGA). */
// `moderate` (revert/freeze/patrol, never manage) is member-only, and share links cannot carry it.
// `manageAccess` is space-only (space#access_manager). `trash` and `linkShare` are page-only check
// verbs derived in the model. No role grants them directly.
export type Capability = "view" | "comment" | "edit" | "manage" | "moderate" | "delete" | "share" | "settings" | "publish" | "manageAccess" | "trash" | "linkShare";

/**
 * Branding accent presets. Stored as keys, so that the web app's palette can change
 * without a data migration. Null clears the accent.
 */
export const ACCENT_PRESETS = [
  "blue", "indigo", "violet", "green", "teal", "amber", "rose", "slate",
] as const;
export type AccentKey = (typeof ACCENT_PRESETS)[number];
export function isAccentKey(v: unknown): v is AccentKey {
  return typeof v === "string" && (ACCENT_PRESETS as readonly string[]).includes(v);
}

/**
 * Workspace theme axes, each a closed set of keys mapped to tokens by the web app. The first key
 * of each axis is the default.
 */
export const THEME_OPTIONS = {
  palette: ["neutral", "warm", "cool"],
  font: ["default", "system", "serif"],
  radius: ["default", "sharp", "round"],
  density: ["comfortable", "compact"],
} as const;
export type ThemeAxis = keyof typeof THEME_OPTIONS;
export type TenantTheme = { [A in ThemeAxis]: (typeof THEME_OPTIONS)[A][number] };
export const THEME_AXES = Object.keys(THEME_OPTIONS) as ThemeAxis[];
export function isThemeKey<A extends ThemeAxis>(axis: A, v: unknown): v is TenantTheme[A] {
  return typeof v === "string" && (THEME_OPTIONS[axis] as readonly string[]).includes(v);
}

/** Tenant isolation strategy. Only resolvers branch on it, never the app. */
export type TenantIsolation = "logical" | "namespace";

export interface Tenant {
  id: string;
  slug: string; // subdomain
  customDomain?: string;
  isolation: TenantIsolation;
  plan: string;
  // Seats for the seat cap: the Stripe quantity, raised by an active plan grant. Null until either exists.
  seatQuantity: number | null;
  // The Stripe quantity alone. Absent means `seatQuantity`.
  paidSeatQuantity?: number | null;
  // The Stripe plan (with downgrade grace), without grants. Absent means `plan`.
  paidPlan?: string;
  // Active plan grant (voucher or operator grant), already reflected in `plan`.
  grant?: TenantPlanGrant | null;
  // When removal was requested (start of the grace period), null or absent for an active workspace.
  removalRequestedAt?: Date | null;
}

// A plan given to a workspace outside Stripe, until a date or with no end.
export interface TenantPlanGrant {
  id: string;
  plan: string;
  seats: number | null;
  endsAt: Date | null;
  lapsesAt: Date | null;
  source: 'voucher' | 'operator';
  active: boolean;
}

export interface Space {
  id: string;
  tenantId: string;
  name: string;
}

export interface Page {
  id: string;
  tenantId: string;
  spaceId: string;
  parentId: string | null;
  title: string;
}

/** Principal resolved from a verified token (member or guest). */
export type Principal =
  | { kind: "member"; tenantId: string; userId: string; groups: string[] }
  | { kind: "guest"; tenantId: string; shareLinkId: string; resource: ResourceRef; capability: Capability };

export interface ResourceRef {
  type: "page" | "space";
  id: string;
}

/** Claims carried by an app-signed guest share token. */
export interface GuestTokenClaims {
  tenantId: string;
  shareLinkId: string;
  resource: ResourceRef;
  capability: Capability;
  // Per-session pseudonym for an anonymous editor (`anon:<12 hex>`, HMAC of a random nonce). For
  // display and attribution only. The FGA principal stays `share_link:<id>`. Not derived from PII or IP.
  anonId?: string;
  // Epoch second when the guest first exchanged the link (after any password check). Copied by
  // every refresh so the twelve-hour limit applies to the whole guest session. Absent means `iat`.
  ses?: number;
  iat: number;
  exp: number;
}

/** Yjs document name = stable, tenant-namespaced room id. Never cross tenants. */
export function docName(tenantId: string, pageId: string): string {
  return `t:${tenantId}:p:${pageId}`;
}

/** Denormalized ACL projected onto each search document (Meilisearch). */
export interface SearchDoc {
  id: string;
  tenantId: string;
  spaceId: string;
  title: string;
  /** The published frontmatter `icon:` (one emoji), or null. */
  icon?: string | null;
  body: string;
  viewerUsers: string[];
  viewerGroups: string[];
  isPublic: boolean;
  /**
   * Readable by every tenant member: published, not private, and the space grants
   * `tenant:T#member`. Matched only for known members, never guests. Absent means false.
   */
  tenantWide?: boolean;
  updatedAt: number;
}
