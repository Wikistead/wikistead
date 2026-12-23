// Gates creation forms (API keys and webhooks on Free) on GET /entitlements, and the server still rejects
// the create. Nothing is drawn until it answers, and a failed read shows a retry instead of an open form.
export type IssuanceGate = "loading" | "error" | "locked" | "open";

export function issuanceGate(
  ent: { isError?: boolean; data?: { apiAccess?: boolean; webhooks?: boolean } | null },
  lever: "apiAccess" | "webhooks",
): IssuanceGate {
  if (ent.isError) return "error";
  if (!ent.data) return "loading";
  return ent.data[lever] === false ? "locked" : "open";
}
