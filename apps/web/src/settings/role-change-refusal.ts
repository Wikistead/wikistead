import { ApiError } from "../data/apiClient";

/**
 * Maps a refused member write to its message key. Each code needs a different fix.
 */
export function roleChangeRefusalKey(e: unknown): string {
  if (!(e instanceof ApiError)) return "toast.actionFailed";
  switch (e.code) {
    // Group-granted admin can be lost by an IdP change, so one direct admin must remain.
    case "last_direct_admin":
      return "members.lastDirectAdmin";
    // Nobody else holds admin.
    case "last_admin":
      return "members.lastAdmin";
    // Admins remain but none could sign in. The fix is a credential or connection, and adding an admin would not help.
    case "login_lockout":
      return "members.lockoutRefused";
    // An unproven sign-in method would be the only one left, or (`floor: 'sso_exempt'`) no SSO-exempt
    // admin would remain.
    case "confirm_required":
      return e.floor === "sso_exempt" ? "members.exemptFloorConfirmRequired" : "members.confirmRequired";
    // A suspended member's role is not changed until they are back (members.ts).
    case "member_suspended":
      return "members.suspendedRoleChange";
    // Invitation mail has an hourly budget (429). Shared here because resend buttons use the same toast.
    case "invite_rate_limited":
      return "members.inviteRateLimited";
    default:
      return "toast.actionFailed";
  }
}
