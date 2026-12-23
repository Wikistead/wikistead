// Which space settings tabs the user can reach (layout, landing redirect, sidebar). A test requires every
// capability field to open a tab, so a new server verb cannot ship without a screen.
export interface SpaceSignals {
  capability?: "view" | "edit" | "manage";
  canModerate?: boolean;
  canManageAccess?: boolean;
}

/**
 * Tab keys in display order, which the layout sorts by. Trash is last, at the destructive end.
 */
export const SPACE_TAB_KEYS = ["general", "members", "pages", "import", "moderation", "analytics", "trash"] as const;
export type SpaceTabKey = (typeof SPACE_TAB_KEYS)[number];

/**
 * What each non-manager capability opens. Managers get every tab. Other verbs open just their own.
 */
const TAB_FOR: { readonly [K in keyof Omit<SpaceSignals, "capability">]-?: SpaceTabKey } = {
  canModerate: "moderation",
  canManageAccess: "members",
};

export function reachableSpaceTabs(space: SpaceSignals | undefined): SpaceTabKey[] {
  if (!space) return [];
  if (space.capability === "manage") return [...SPACE_TAB_KEYS];
  const open = new Set<SpaceTabKey>();
  for (const [signal, tab] of Object.entries(TAB_FOR) as [keyof typeof TAB_FOR, SpaceTabKey][]) {
    if (space[signal] === true) open.add(tab);
  }
  // Editors can trash pages, so they can restore them. Permanent delete is gated per row by canPurge.
  if (space.capability === "edit") open.add("trash");
  // One order for everyone.
  return SPACE_TAB_KEYS.filter((k) => open.has(k));
}

/** Where `/settings` lands: the first tab the user can reach. */
export function landingSpaceTab(space: SpaceSignals | undefined): SpaceTabKey | null {
  return reachableSpaceTabs(space)[0] ?? null;
}
