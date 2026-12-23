// Typed wrappers for member management. Most endpoints are admin-only on the server, and a non-admin gets 403.
import { apiFetch, ApiError } from "./apiClient";
import i18n from "i18next";

export interface Member {
  sub: string;
  email: string | null;
  displayName: string | null;
  pictureUrl: string | null;
  role: "admin" | "member";
  /** Group names, used to show roles granted through a group. */
  groups?: string[] | null;
  createdAt: string;
  /** Whether the identity came from an external IdP or a local password sign-up. */
  identitySource?: "oidc" | "local";
  /** A password is set (the credential itself never leaves the server). */
  hasPassword?: boolean;
  /** Whether the member could still sign in without a password, by the same server rule that refuses the
   *  removal. Not derivable from `identitySource`. */
  hasAnotherWayIn?: boolean;
  /** A confirmed second factor exists, so the console only offers a reset when there is one. */
  hasFactor?: boolean;
  /** When the member was suspended. Null or absent means active. */
  deactivatedAt?: string | null;
  /** Why the member is suspended. Only an `admin` suspension can be undone here. */
  deactivationReason?: "scim" | "admin" | "downgrade_freeze" | null;
  /** A deferred SCIM removal. The member stays active meanwhile. */
  pendingScimRemovalAt?: string | null;
  /** Mail to this member's address bounced. No reason is exposed. */
  mailUndeliverable?: boolean;
}
export interface Invite {
  id: string;
  email: string | null;
  role: "admin" | "member";
  invitedBy: string;
  expiresAt: string;
  createdAt: string;
  /** When this invitation was last mailed, or null if it was never sent. */
  lastEmailedAt?: string | null;
  /** Mail to the invitation's address bounced or was refused. */
  mailUndeliverable?: boolean;
  /** Too many wrong verification codes, so password sign-up is locked until the invite is reissued. */
  codeLocked?: boolean;
}

/** One page of members, plus the cursor for the next. `q` is a server query (see MembersPage). */
export async function listMembers(
  token: string, opts: { cursor?: string | null; q?: string } = {},
): Promise<{ members: Member[]; nextCursor: string | null }> {
  const params = new URLSearchParams();
  if (opts.cursor) params.set("cursor", opts.cursor);
  if (opts.q?.trim()) params.set("q", opts.q.trim());
  const qs = params.toString();
  const r = await apiFetch<{ members: Member[]; nextCursor: string | null }>(`/members${qs ? `?${qs}` : ""}`, token);
  return { members: r?.members ?? [], nextCursor: r?.nextCursor ?? null };
}
/** All invitations, following every page, so each one can be revoked or reissued. */
export async function listInvites(token: string): Promise<Invite[]> {
  const all: Invite[] = [];
  let cursor: string | null = null;
  // Stop on the cursor. An empty page is not the end.
  do {
    const q: string = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
    const r: { invites: Invite[]; nextCursor: string | null } | null =
      await apiFetch(`/members/invites${q}`, token);
    if (!r) break;
    all.push(...(r.invites ?? []));
    cursor = r.nextCursor ?? null;
  } while (cursor);
  return all;
}
/** For the workspace banner. Not admin-only: if the last admin is the one pending removal, nobody would
 *  see the notice. */
export async function fetchPendingRemovalNotice(token: string): Promise<boolean> {
  const r = await apiFetch<{ pending: boolean }>("/members/pending-notice", token);
  return r?.pending ?? false;
}
// `inviteUrl` is null when the deployment has no public address yet (WKS_PUBLIC_BASE_URL unset).
export async function createInvite(token: string, body: { email: string; role: "admin" | "member"; roleId?: string | null }): Promise<{ inviteUrl: string | null; emailed: boolean; addressMismatch?: { declared: string; served: string } }> {
  // `addressMismatch`: the configured address names a different host than the one serving this request.
  return (await apiFetch<{ inviteUrl: string | null; emailed: boolean; addressMismatch?: { declared: string; served: string } }>("/members/invites", token,
    // Fallback language for the invitation mail.
    { method: "POST", body: JSON.stringify({ ...body, language: i18n.language }) }))!;
}
/** Tokens are stored hashed, so reissue mints a new link and the old one stops working. The link is
 *  returned even with `email`, since sending is best-effort. */
export async function reissueInvite(token: string, id: string, opts: { email?: boolean } = {}): Promise<{ inviteUrl: string | null; emailed: boolean; previousLinkRevoked: boolean }> {
  return (await apiFetch<{ inviteUrl: string | null; emailed: boolean; previousLinkRevoked: boolean }>(
    `/members/invites/${encodeURIComponent(id)}/reissue`, token,
    { method: "POST", body: JSON.stringify({ email: opts.email === true, language: i18n.language }) },
  ))!;
}
/** How many drafts removing this member would orphan (a count, never titles). Admin-only and audited. */
export async function getOrphanableDraftCount(token: string, sub: string): Promise<number> {
  const r = await apiFetch<{ count: number }>(`/admin/members/${encodeURIComponent(sub)}/orphanable-draft-count`, token);
  if (typeof r?.count !== "number") throw new Error("no count in the answer");
  return r.count;
}
export async function revokeInvite(token: string, id: string): Promise<void> {
  await apiFetch(`/members/invites/${encodeURIComponent(id)}`, token, { method: "DELETE" });
}
export async function changeRole(token: string, sub: string, role: "admin" | "member"): Promise<void> {
  await apiFetch(`/members/${encodeURIComponent(sub)}`, token, { method: "PATCH", body: JSON.stringify({ role }) });
}
export async function removeMember(token: string, sub: string): Promise<void> {
  await apiFetch(`/members/${encodeURIComponent(sub)}`, token, { method: "DELETE" });
}

// Erase one member's page-analytics reading history, for data subject requests (the member keeps access).
export async function eraseMemberAnalytics(token: string, sub: string): Promise<void> {
  await apiFetch(`/admin/analytics/member/${encodeURIComponent(sub)}`, token, { method: "DELETE" });
}

export { ApiError };

/** Remove a member's password. Refusals carry a code (`last_way_in`, `sso_exemption_required`). */
export async function removePassword(token: string, sub: string): Promise<void> {
  await apiFetch<{ removed: boolean } | null>(`/members/${encodeURIComponent(sub)}/password-setup`, token, { method: "DELETE" });
}

/**
 * Clear a member's second factors so they can enrol again. No recovery link is returned, since it would
 * bypass the second factor.
 */
export async function resetFactors(token: string, sub: string): Promise<number> {
  const res = await apiFetch<{ removed: number } | null>(
    `/members/${encodeURIComponent(sub)}/factors`, token, { method: "DELETE" });
  return res?.removed ?? 0;
}

/** Suspend a member (sign-in blocked, grants stripped, keys revoked, sessions ended). */
export async function suspendMember(token: string, sub: string): Promise<void> {
  await apiFetch<{ suspended: boolean } | null>(`/members/${encodeURIComponent(sub)}/suspend`, token, { method: "POST" });
}
/** Reactivate a member. Group-derived roles return only when the directory re-adds them. */
export async function reactivateMember(token: string, sub: string): Promise<void> {
  await apiFetch<{ reactivated: boolean } | null>(`/members/${encodeURIComponent(sub)}/reactivate`, token, { method: "POST" });
}

// Returns a setup link for the admin to pass on. The password binds to the member's existing account.
export async function enablePassword(token: string, sub: string): Promise<{ setupUrl: string; email: string }> {
  const res = await apiFetch<{ setupUrl: string; email: string } | null>(`/members/${encodeURIComponent(sub)}/password-setup`, token, { method: "POST" });
  if (!res) throw new Error("password setup returned nothing");
  return res;
}

// ── The workspace invite link ──────────────────────────────────────────────────────────────────────
/** The live link as the settings screen sees it. `url` is null when the workspace has no public address. */
export interface InviteLinkInfo {
  id: string;
  url: string | null;
  /** `live`, or why it no longer admits anyone. */
  state: "live" | "expired" | "used_up";
  createdAt: string;
  createdBy: string;
  expiresAt: string | null;
  maxUses: number | null;
  useCount: number;
  allowedDomains: string[];
  /** Joins refused because no paid seat was free (the link never buys one). */
  seatRefusals: number;
  lastSeatRefusalAt: string | null;
  /** Joins wait for an administrator's approval (default off). */
  requireApproval: boolean;
}
export interface InviteLinkJoin { sub: string; name: string | null; email: string | null; joinedAt: string; viaCurrentLink: boolean; stillMember: boolean }
export interface InviteLinkState {
  link: InviteLinkInfo | null;
  joins: InviteLinkJoin[];
  /** Sign-in methods available to a link holder (password sign-up needs mail). */
  doors: { password: boolean; connections: number };
  /** SCIM provisioning is on: no link is created, used or approved. */
  scimManaged: boolean;
  /** Join requests waiting for approval (the members page badge). */
  pendingRequests: number;
  choices: { expiryDays: number[]; defaultExpiryDays: number; maxUsesCap: number; maxDomains: number; requestTtlDays: number };
}
export interface InviteLinkSettingsInput { expiresInDays?: number | null; maxUses?: number | null; allowedDomains?: string[]; requireApproval?: boolean }

export async function getInviteLink(token: string): Promise<InviteLinkState> {
  return (await apiFetch<InviteLinkState>("/members/invite-link", token))!;
}
/** Create or regenerate the link. The previous one stops working at once. */
export async function createInviteLink(token: string, settings: InviteLinkSettingsInput = {}): Promise<{ link: InviteLinkInfo; regenerated: boolean }> {
  return (await apiFetch<{ link: InviteLinkInfo; regenerated: boolean }>("/members/invite-link", token, { method: "POST", body: JSON.stringify(settings) }))!;
}
export async function updateInviteLink(token: string, settings: InviteLinkSettingsInput): Promise<{ link: InviteLinkInfo }> {
  return (await apiFetch<{ link: InviteLinkInfo }>("/members/invite-link", token, { method: "PATCH", body: JSON.stringify(settings) }))!;
}
/** Turn the link off for good. Turning links on again makes a new one. */
export async function disableInviteLink(token: string): Promise<void> {
  await apiFetch("/members/invite-link", token, { method: "DELETE" });
}

/** A pending join request: a verified address that asked to join through a link with approval on. Not a member. */
export interface InviteLinkRequest {
  id: string; email: string; name: string | null; requestedAt: string; expiresAt: string;
  viaCurrentLink: boolean;
  /** Why the last approval could not seat them (`seat_limit`), if it was tried. */
  lastRefusal: string | null; lastRefusalAt: string | null;
}
export async function listInviteLinkRequests(token: string): Promise<{ requests: InviteLinkRequest[]; total: number }> {
  return (await apiFetch<{ requests: InviteLinkRequest[]; total: number }>("/members/invite-link/requests", token))!;
}
/** Approve: they become a member. 402 `seat_limit` keeps the request waiting (never a seat purchase). */
export async function approveInviteLinkRequest(token: string, id: string): Promise<void> {
  await apiFetch(`/members/invite-link/requests/${encodeURIComponent(id)}/approve`, token, { method: "POST" });
}
/** Deny. This is final for the request, and they are told by mail. */
export async function denyInviteLinkRequest(token: string, id: string): Promise<void> {
  await apiFetch(`/members/invite-link/requests/${encodeURIComponent(id)}/deny`, token, { method: "POST" });
}
