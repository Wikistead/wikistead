import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Blocks } from "lucide-react";
import { Button } from "../ui/Button";
import { ConfirmDialog } from "../ui/dialogs";
import { ListRow, ListBox } from "../ui/list-rows";
import { LoadFailed } from "../ui/LoadFailed";
import { SettingsSection } from "../ui/SettingsSection";
import { notify } from "../ui/toast";
import { relTime } from "../ui/relative-time";
import { useProductName } from "../app/product-name";
import { useConnectedApps, useDisconnectApp, type ConnectedApp } from "../data/queries";
import { problemToast } from "../data/problem-message";

// Apps connected through the MCP consent page. App names are self-reported, so the registered redirect
// host is shown too. "Last used" is the latest token refresh, so it is labelled approximate.

const HOUR_MS = 3600_000;
const LOOPBACK = /^(localhost|\[?::1\]?|127(\.\d{1,3}){3})$/;

export function ConnectedAppsPanel() {
  const { t, i18n } = useTranslation();
  const product = useProductName();
  const apps = useConnectedApps();
  const disconnect = useDisconnectApp();
  const [confirming, setConfirming] = useState<ConnectedApp | null>(null);
  const nameOf = (a: ConnectedApp) => a.name?.trim() || t("account.connectedAppUnnamed");

  // A failed read must not look like "nothing is connected".
  if (apps.isError) {
    return (
      <SettingsSection icon={Blocks} heading={t("account.connectedAppsTitle")} testId="connected-apps-panel">
        <LoadFailed testId="connected-apps-failed" onRetry={() => { void apps.refetch(); }} />
      </SettingsSection>
    );
  }
  // Loading, or a sign-in that has no such list. The session list above already says so for the latter.
  if (!apps.data) return null;

  const hostsOf = (a: ConnectedApp) =>
    [...new Set(a.hosts.map((h) => (LOOPBACK.test(h) ? t("account.connectedAppThisComputer") : h)))];

  const onConfirm = () => {
    const target = confirming;
    setConfirming(null);
    if (!target) return;
    disconnect.mutate(target.clientId, {
      onSuccess: () => notify.success(t("account.connectedAppDisconnected")),
      onError: problemToast(t, "account.connectedAppDisconnectFailed"),
    });
  };

  return (
    <SettingsSection icon={Blocks} heading={t("account.connectedAppsTitle")}
      description={t("account.connectedAppsDesc", { product })} testId="connected-apps-panel">
      {apps.data.length === 0 ? (
        <p className="m-0 text-sm text-fg-dim" data-testid="connected-apps-empty">{t("account.connectedAppsEmpty")}</p>
      ) : (
        <ListBox data-testid="connected-app-list">
          {apps.data.map((a) => {
            const since = relTime(a.connectedAt, i18n.language);
            const used = relTime(a.lastUsedAt, i18n.language);
            const recent = Date.now() - Date.parse(a.lastUsedAt) < HOUR_MS;
            return (
              <ListRow key={a.clientId} data-testid="connected-app-row">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm" data-testid="connected-app-name"><bdi>{nameOf(a)}</bdi></div>
                  <div className="text-xs text-fg-dim [overflow-wrap:anywhere]">
                    {hostsOf(a).length > 0 && <><span data-testid="connected-app-hosts">{hostsOf(a).join(", ")}</span>{" · "}</>}
                    <span data-testid="connected-app-access">{t(a.access === "write" ? "account.connectedAppWrite" : "account.connectedAppRead")}</span>
                    {" · "}
                    <span data-tip={since.abs}>{t("account.connectedAppSince", { when: since.rel })}</span>
                    {" · "}
                    <span data-testid="connected-app-last-used">
                      {recent ? t("account.sessionActiveRecently") : t("account.connectedAppLastUsed", { when: used.rel })}
                    </span>
                  </div>
                </div>
                <Button size="sm" variant="dangerGhost" className="flex-none" disabled={disconnect.isPending}
                  onClick={() => setConfirming(a)} data-testid="connected-app-disconnect">
                  {t("account.connectedAppDisconnect")}
                </Button>
              </ListRow>
            );
          })}
        </ListBox>
      )}
      <ConfirmDialog
        open={confirming !== null}
        title={t("account.connectedAppDisconnectTitle", { name: confirming ? nameOf(confirming) : "" })}
        message={t("account.connectedAppDisconnectConfirm")}
        confirmLabel={t("account.connectedAppDisconnect")}
        confirmTestId="connected-app-disconnect-confirm"
        onClose={() => setConfirming(null)}
        onConfirm={onConfirm}
      />
    </SettingsSection>
  );
}
