import { useRef } from "react";
import type { TenantSamlDTO } from "../data/queries";
import { ApiError } from "../data/apiClient";

export type SamlSectionState =
  | { kind: "hidden" } // route not mounted (404): show nothing
  | { kind: "locked" } // unentitled plan (403 with upgrade marker): UpgradeNotice
  | { kind: "form"; data: TenantSamlDTO | null }; // entitled. null data means not configured yet

export function samlSectionState(q: { isError: boolean; error: unknown; data?: TenantSamlDTO | null }): SamlSectionState {
  if (q.isError) {
    const status = q.error instanceof ApiError ? q.error.status : undefined;
    if (status === 404) return { kind: "hidden" };
    if (status === 403) return { kind: "locked" };
    return { kind: "hidden" }; // unknown failure: do not render a half-working auth form
  }
  return { kind: "form", data: q.data ?? null };
}


/** The last settled state of the SAML read, with the error that produced it. */
export interface SettledSaml { state: SamlSectionState; error: unknown }

/**
 * The SAML read's last settled answer, held across refetches. TanStack Query v5 puts a query with an
 * error and no data (the unentitled 403) back into `pending` on refetch, which would unmount the row
 * gated on it and, through its expansion's second observer, start a refetch loop.
 */
export function useSettledSaml(q: { isPending: boolean; isError: boolean; error: unknown; data?: TenantSamlDTO | null }): SettledSaml | null {
  const last = useRef<SettledSaml | null>(null);
  if (!q.isPending) last.current = { state: samlSectionState(q), error: q.error };
  return last.current;
}

