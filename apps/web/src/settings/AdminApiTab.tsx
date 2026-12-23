import { useTranslation } from "react-i18next";
import { useApiKeys, useApiPolicy, useUpdateApiPolicy, useEntitlements, type ApiScope } from "../data/queries";
import { UpgradeNotice } from "../ui/UpgradeNotice";
import { issuanceGate } from "../ui/issuance-gate";
import { LoadFailed } from "../ui/LoadFailed";
import { Select } from "../ui/Select";
import { notify } from "../ui/toast";
import { SettingsField } from "../ui/SettingsField";
import { SettingsSection } from "../ui/SettingsSection";
import { ApiKeysPanel } from "./ApiKeysPanel";
import { SettingsPane } from "./SettingsShell";
import { problemToast } from "../data/problem-message";

// Admin view of API keys: every key in the workspace and the maximum scope keys may be issued with.
// Who may issue keys is the `issueApiKeys` role capability, set on the Roles tab.
export function AdminApiTab() {
  const { t } = useTranslation();
  const keys = useApiKeys();
  const policy = useApiPolicy();
  const updatePolicy = useUpdateApiPolicy();
  // Gate the issue form on the entitlement, so a plan without API access does not fail on submit.
  const ent = useEntitlements();
  const gate = issuanceGate(ent, "apiAccess");

  // Until the policy loads (or if it fails), assume the narrowest scope, "read".
  const cap: ApiScope = policy.data?.maxScope ?? "read";
  // Saves on change. Only a failure shows a toast, since the select would otherwise snap back silently.
  const saved = { onError: problemToast(t) };

  return (
    <SettingsPane width="page" testId="admin-api" title={t("adminApi.title")} description={t("adminApi.body")}>

      <SettingsSection heading={t("adminApi.policySection")}>
        {policy.isError ? (
          <LoadFailed testId="admin-api-policy-failed" onRetry={() => { void policy.refetch(); }} />
        ) : (
          <SettingsField label={t("adminApi.policy")}>
            {(field) => (
              <Select
                {...field}
                value={cap}
                disabled={policy.isLoading}
                onChange={(v) => updatePolicy.mutate({ maxScope: v as ApiScope }, saved)}
                testId="api-policy"
                size="sm"
                options={[{ value: "write", label: t("adminApi.policyWrite") }, { value: "read", label: t("adminApi.policyRead") }]}
              />
            )}
          </SettingsField>
        )}
      </SettingsSection>

      {/* ApiKeysPanel receives rows as a prop, so the load failure is reported here. */}
      {keys.isError && <LoadFailed testId="admin-api-keys-failed" onRetry={() => { void keys.refetch(); }} />}
      {/* Issuing waits for the policy to load so it never uses the fallback scope. */}
      {gate === "locked" && (
        <UpgradeNotice kind="entitlement" isAdmin testId="api-keys-upgrade" lever="apiAccess"
          title={t("adminApi.lockedTitle")} body={t("adminApi.lockedBody")} />
      )}
      {ent.isError && <LoadFailed testId="api-keys-entitlements-failed" onRetry={() => { void ent.refetch(); }} />}
      {!keys.isError && (
        <ApiKeysPanel keys={keys.data ?? []} canIssue={!policy.isError && gate === "open"} maxScope={cap} maxAgeDays={policy.data?.maxAgeDays ?? null} admin />
      )}
    </SettingsPane>
  );
}
