// The billing screen's AI row. AI runs on the customer's own key, so no token ceiling is shown:
// `needsKey` means the plan has AI but no key is set, and `hidden` means no AI on this plan.
export type AiUsageRow = "usage" | "needsKey" | "hidden";

export function aiUsageRow(capability: { entitled: boolean; configured: boolean } | null | undefined): AiUsageRow {
  if (!capability || capability.configured) return "usage";
  return capability.entitled ? "needsKey" : "hidden";
}
