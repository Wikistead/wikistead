import { useState } from "react";
import { useTranslation } from "react-i18next";
import { MonitorSmartphone, LogOut } from "lucide-react";
import { Button } from "../ui/Button";
import { ConfirmDialog } from "../ui/dialogs";
import { Badge } from "../ui/Badge";
import { ListRow, ListBox } from "../ui/list-rows";
import { LoadFailed } from "../ui/LoadFailed";
import { SettingsSection } from "../ui/SettingsSection";
import { notify } from "../ui/toast";
import { relTime } from "../ui/relative-time";
import { useProductName } from "../app/product-name";
import { useMySessions, useRevokeSession, useSignOutOtherSessions, type MemberSession } from "../data/queries";
import { problemToast } from "../data/problem-message";

// Active sessions. Rows use an opaque handle and never the cookie value. IP addresses are not retained.
// "Last active" is accurate only to the hour.

const HOUR_MS = 3600_000;

/** The locale key for how a session signed in. Exported for tests. */
export function sessionDoorKey(door: MemberSession["door"]): string {
  switch (door) {
    case "local+factor": return "account.sessionDoorLocalFactor";
    case "federated": return "account.sessionDoorFederated";
    case "operator": return "account.sessionDoorOperator";
    case "account": return "account.sessionDoorAccount";
    case "account+factor": return "account.sessionDoorAccountFactor";
    default: return "account.sessionDoorLocal";
  }
}

export function SessionsPanel() {
  const { t, i18n } = useTranslation();
  const product = useProductName();
  const sessions = useMySessions();
  const revoke = useRevokeSession();
  const others = useSignOutOtherSessions();
  // Ending a session cannot be undone, so it is confirmed first.
  const [confirming, setConfirming] = useState<{ kind: "one"; id: string } | { kind: "others" } | null>(null);

  // A failed read must not look like "signed in nowhere else".
  if (sessions.isError) {
    return (
      <SettingsSection icon={MonitorSmartphone} heading={t("account.sessionsTitle")} testId="sessions-panel">
        <LoadFailed testId="sessions-failed" onRetry={() => { void sessions.refetch(); }} />
      </SettingsSection>
    );
  }
  if (!sessions.data) return null;
  // Not a browser session (API key, IdP bearer token): there is no list to show, and this is not an error.
  if (!sessions.data.listable) {
    return (
      <SettingsSection icon={MonitorSmartphone} heading={t("account.sessionsTitle")} testId="sessions-panel">
        <p className="m-0 text-sm text-fg-dim" data-testid="sessions-unlistable">{t("account.sessionsUnlistable")}</p>
      </SettingsSection>
    );
  }

  const list = sessions.data.sessions;
  const otherCount = list.filter((s) => !s.current).length + sessions.data.more;

  const onConfirm = () => {
    const target = confirming;
    setConfirming(null);
    if (!target) return;
    if (target.kind === "one") {
      // A session that already ended disappears on invalidation.
      revoke.mutate(target.id, {
        onSuccess: () => notify.success(t("account.sessionRevoked")),
        onError: problemToast(t, "account.sessionRevokeFailed"),
      });
    } else {
      others.mutate(undefined, {
        onSuccess: () => notify.success(t("account.sessionsOthersSignedOut")),
        onError: problemToast(t, "account.sessionRevokeFailed"),
      });
    }
  };

  const lastActive = (s: MemberSession) => {
    if (Date.now() - s.lastActiveAt < HOUR_MS) return t("account.sessionActiveRecently");
    return t("account.sessionLastActive", { when: relTime(new Date(s.lastActiveAt).toISOString(), i18n.language).rel });
  };

  return (
    <SettingsSection icon={MonitorSmartphone} heading={t("account.sessionsTitle")}
      description={t("account.sessionsDesc")} testId="sessions-panel"
      action={otherCount > 0 ? (
        <Button size="sm" variant="dangerGhost" disabled={others.isPending}
          onClick={() => setConfirming({ kind: "others" })} data-testid="sessions-sign-out-others">
          <LogOut size={14} aria-hidden /> {t("account.sessionsSignOutOthers")}
        </Button>
      ) : undefined}>
      <ListBox data-testid="session-list">
        {list.map((s) => {
          const signedIn = relTime(new Date(s.createdAt).toISOString(), i18n.language);
          return (
            <ListRow key={s.id} data-testid="session-row" data-current={s.current ? "true" : undefined}>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-sm">
                  <span className="truncate" data-testid="session-device">{s.device ?? t("account.sessionDeviceUnknown")}</span>
                  {s.current && <Badge data-testid="session-current">{t("account.sessionCurrent")}</Badge>}
                </div>
                <div className="text-xs text-fg-dim">
                  <span>{t(sessionDoorKey(s.door), { product })}</span>
                  {" · "}
                  <span data-tip={signedIn.abs}>{t("account.sessionSignedIn", { when: signedIn.rel })}</span>
                  {" · "}
                  <span data-testid="session-last-active">{s.current ? t("account.sessionActiveNow") : lastActive(s)}</span>
                </div>
              </div>
              {!s.current && (
                <Button size="sm" variant="dangerGhost" className="flex-none" disabled={revoke.isPending}
                  onClick={() => setConfirming({ kind: "one", id: s.id })} data-testid="session-revoke">
                  {t("account.sessionRevoke")}
                </Button>
              )}
            </ListRow>
          );
        })}
      </ListBox>
      {sessions.data.more > 0 && (
        <p className="mb-0 mt-2 text-xs text-fg-dim" data-testid="sessions-more">
          {t("account.sessionsMore", { count: sessions.data.more })}
        </p>
      )}
      <ConfirmDialog
        open={confirming !== null}
        title={confirming?.kind === "others" ? t("account.sessionsSignOutOthersTitle") : t("account.sessionRevokeTitle")}
        message={confirming?.kind === "others" ? t("account.sessionsSignOutOthersConfirm") : t("account.sessionRevokeConfirm")}
        confirmLabel={confirming?.kind === "others" ? t("account.sessionsSignOutOthers") : t("account.sessionRevoke")}
        confirmTestId="session-revoke-confirm"
        onClose={() => setConfirming(null)}
        onConfirm={onConfirm}
      />
    </SettingsSection>
  );
}
