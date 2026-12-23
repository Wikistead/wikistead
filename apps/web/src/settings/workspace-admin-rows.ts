// Workspace admins have full access to every shared space without a grant (`admin_reach`), so the roster
// shows them as read-only "automatic" rows. An admin with a direct grant keeps that row, with a note.
import type { SpaceWorkspaceAdmin } from "../data/queries";

/** Above this many automatic rows the list collapses into one expandable "Workspace admins (N)" row. */
export const WORKSPACE_ADMINS_COLLAPSE_ABOVE = 5;

export interface WorkspaceAdminSplit {
  /** Admins with no direct row on the roster: each becomes a read-only automatic row. */
  automatic: SpaceWorkspaceAdmin[];
  /** Principals whose direct row also gets the automatic note. */
  noted: Set<string>;
  /** Whether the automatic rows start collapsed behind one summary row. */
  collapsed: boolean;
}

export function splitWorkspaceAdmins(
  admins: readonly SpaceWorkspaceAdmin[],
  directPrincipals: ReadonlySet<string>,
): WorkspaceAdminSplit {
  const automatic: SpaceWorkspaceAdmin[] = [];
  const noted = new Set<string>();
  for (const a of admins) {
    if (directPrincipals.has(a.grantee)) noted.add(a.grantee);
    else automatic.push(a);
  }
  return { automatic, noted, collapsed: automatic.length > WORKSPACE_ADMINS_COLLAPSE_ABOVE };
}
