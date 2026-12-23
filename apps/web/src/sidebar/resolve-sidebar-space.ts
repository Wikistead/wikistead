// Which space's tree the sidebar paints, as a pure function so it can be tested. It must neither
// stall while the page resolves nor switch spaces unexpectedly.
export type SidebarSpace =
  | { kind: "space"; id: string }
  | { kind: "pending" } // a page-open is in flight and there is nothing correct to guess yet
  | { kind: "none" }; // no page open, no stored preference, and no space exists at all

export interface SidebarSpaceInput {
  activeSpaceId: string | null | undefined;
  pageId: string | null; // null off the /p/:pageId route
  pageQuery: { status: "pending" | "success" | "error"; spaceId?: string };
  spaces: { id: string }[]; // firstPage ∪ resolveQ.data
  resolvedActive: Record<string, unknown | null> | undefined; // resolveQ.data
}

export function resolveSidebarSpace(input: SidebarSpaceInput): SidebarSpace {
  // A page is open and there is no stored preference: derive from the page, never spaces[0].
  if (input.pageId && !input.activeSpaceId) {
    if (input.pageQuery.status === "success") {
      if (input.pageQuery.spaceId) return { kind: "space", id: input.pageQuery.spaceId };
      // `PageMeta.spaceId` is required, so this should not happen. Fall through so the sidebar does not
      // stay pending forever.
    } else if (input.pageQuery.status === "pending") {
      return { kind: "pending" }; // the pending render contract
    }
    // Error, or success without a spaceId: same spaces[0] fallback as having no stored id.
  }
  // The stored-preference rule.
  if (!input.activeSpaceId) return input.spaces[0] ? { kind: "space", id: input.spaces[0].id } : { kind: "none" };
  if (input.resolvedActive === undefined) return { kind: "space", id: input.activeSpaceId }; // trust while resolving (no boot stall)
  if (input.resolvedActive[input.activeSpaceId] != null) return { kind: "space", id: input.activeSpaceId }; // resolved, still valid
  return input.spaces[0] ? { kind: "space", id: input.spaces[0].id } : { kind: "none" }; // definitively gone
}
