// Space picker filtering on the API key form. A ticked space is never filtered out, or the form would
// submit a selection the user cannot see.
export interface SpaceOption {
  id: string;
  name: string;
  // For the row's space icon. Optional, since filtering does not use it.
  iconImageUrl?: string | null;
}

/**
 * The options to show for a query and the current selection. Case-insensitive substring match on the
 * name (not the id slug). Whitespace-only input does not filter.
 */
export function filterSpaceOptions(
  spaces: readonly SpaceOption[],
  query: string,
  picked: readonly SpaceOption[],
): SpaceOption[] {
  // A server-side filter may omit a picked space, so missing picked rows are prepended (with their names).
  const chosen = new Set(picked.map((s) => s.id));
  const q = query.trim().toLowerCase();
  const base = q ? spaces.filter((s) => chosen.has(s.id) || s.name.toLowerCase().includes(q)) : [...spaces];
  const present = new Set(base.map((s) => s.id));
  const missingPicked = picked.filter((s) => !present.has(s.id));
  return [...missingPicked, ...base];
}

// No hidden count, since the client only holds the first page. The picker shows a "more" line.