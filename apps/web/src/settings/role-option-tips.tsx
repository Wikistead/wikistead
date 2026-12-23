import { RoleCaps } from "../ui/RoleTip";
import type { SelectOption } from "../ui/Select";

/** A select option that carries the capabilities of its role. */
export interface RoleChoice extends SelectOption {
  /** The role's capabilities, absent when unknown. */
  roleCapabilities?: readonly string[];
}

/**
 * Adds a capability panel to each option that carries `roleCapabilities`, shown on hover or focus.
 * Options without capabilities (e.g. a tenant tier whose defaults are unknown) get no panel.
 */
export function withRoleTips(options: readonly RoleChoice[], scope: "space" | "page" | "tenant"): SelectOption[] {
  return options.map((o) => {
    const caps = o.roleCapabilities;
    if (!caps) return { value: o.value, label: o.label };
    return { value: o.value, label: o.label, hint: <RoleCaps origin="role" scope={scope} roleCapabilities={caps} /> };
  });
}
