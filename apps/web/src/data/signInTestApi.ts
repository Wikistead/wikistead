import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMutation } from "./mutation";
import { apiFetch } from "./apiClient";
import { useSession } from "../session/SessionProvider";
// Test sign-in for an identity provider. Start returns the URL to open in a new tab (the IdP, or a
// result page if discovery failed), and only the current session can read the result.
export function useStartSignInTest() {
  const { token } = useSession();
  return useMutation({
    mutationFn: (target: { kind: "oidc"; id: string } | { kind: "saml" }) =>
      apiFetch<{ url: string }>(target.kind === "saml" ? "/admin/saml/test-sign-in" : `/admin/connections/${encodeURIComponent(target.id)}/test-sign-in`, token, { method: "POST", body: "{}" }),
  });
}

export type SignInTestMatch =
  | { kind: "member"; displayName: string | null; email: string | null; deactivated: boolean }
  | { kind: "auto_enrol" }
  | { kind: "not_member" }
  | { kind: "refused"; reason: "reserved_subject" | "email_required" | "address_taken" };
export interface SignInTestResultDTO {
  kind: "oidc" | "saml"; connectionId: string; connectionName: string | null; ok: boolean; error: string | null; at: string
  claims: {
    sub: string; email: string | null; emailVerified: boolean | null; name: string | null
    groups: string[]; groupsTrusted: boolean; memberSub: string; match: SignInTestMatch
  } | null
}
export function useSignInTestResult(id: string) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["sign-in-test", id],
    queryFn: () => apiFetch<SignInTestResultDTO>(`/admin/sign-in-tests/${encodeURIComponent(id)}`, token),
    retry: false,
    staleTime: Infinity,
  });
}

/** The channel a result page announces itself on, so the sign-in methods tab refreshes "last tested". */
export const SIGN_IN_TEST_CHANNEL = "sign-in-test";

/** The sign-in methods tab listens here, so a result page in another tab refreshes "last tested". */
export function useSignInTestRefresh(): void {
  const qc = useQueryClient();
  useEffect(() => {
    let ch: BroadcastChannel | null = null;
    try {
      ch = new BroadcastChannel(SIGN_IN_TEST_CHANNEL);
      ch.onmessage = () => {
        void qc.invalidateQueries({ queryKey: ["admin-connections"] });
        void qc.invalidateQueries({ queryKey: ["tenant-saml"] });
        void qc.invalidateQueries({ queryKey: ["login-methods-admin"] });
      };
    } catch { /* no BroadcastChannel: the lists refresh on their own staleTime */ }
    return () => ch?.close();
  }, [qc]);
}
