// What an upgrade notice tells the user to do, based on the server's list of admin surfaces: a billing
// link, or "ask an administrator" (also while pending or failed). The billing route enforces access.
export type UpgradePath = "billing" | "ask-admin";

export const BILLING_PATH = "/admin/billing";

export function upgradePath(surfaces: readonly string[] | undefined): UpgradePath {
  return surfaces?.includes("billing") ? "billing" : "ask-admin";
}

/** The i18n key of a plan's display name ("Business" for `team`), or null when no plan is named. */
export function planLabelKey(plan: string | undefined | null): string | null {
  return plan ? `billing.plan_${plan}` : null;
}
