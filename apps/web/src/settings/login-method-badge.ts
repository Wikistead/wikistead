import type { LoginMethodState } from "../data/queries";

// Badge for a method that is selected but blocked by deployment policy or plan. The selection is kept and
// applies again once the restriction is lifted.
export type MethodBadge = "effective" | "byPolicy" | "unentitled" | "off";

export function methodBadge(m: LoginMethodState & { entitled?: boolean }): MethodBadge {
  if (m.effective) return "effective";
  if (!m.inCeiling && m.selected) return "byPolicy";
  if (m.entitled === false && m.selected) return "unentitled";
  return "off";
}
