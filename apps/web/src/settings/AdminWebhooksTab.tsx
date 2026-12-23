import { useState } from "react";
import { ListRow, ListBox } from "../ui/list-rows";
import { useTranslation } from "react-i18next";
import { ListState } from "../ui/ListState";
import { Copy, Trash2 } from "lucide-react";
import { useWebhooks, useCreateWebhook, useDeleteWebhook, useSetWebhookActive, useEntitlements, type WebhookCreated, type WebhookSummary } from "../data/queries";
import { UpgradeNotice } from "../ui/UpgradeNotice";
import { LoadFailed } from "../ui/LoadFailed";
import { issuanceGate } from "../ui/issuance-gate";
import { Button, IconButton } from "../ui/Button";
import { FormRow } from "../ui/FormRow";
import { ConfirmDialog } from "../ui/dialogs";
import { Input } from "../ui/Input";
import { notify } from "../ui/toast";
import { Badge } from "../ui/Badge";
import { Switch } from "../ui/Switch";
import { PANEL_ACCENT } from "../ui/panel";
import { SettingsField } from "../ui/SettingsField";
import { SettingsSection } from "../ui/SettingsSection";
import { SettingsPane } from "./SettingsShell";
import { UnsavedLeaveGuard } from "./UnsavedLeaveGuard";
import { problemToast } from "../data/problem-message";
import { ACTION_ICONS } from "../components/ui/action-icons";

// The sentence explaining why a hook is off. Hooks disabled by an older release have no recorded
// reason and keep the plain label.
const stoppedKey = (h: Pick<WebhookSummary, "disabledReason">) =>
  h.disabledReason === "manual" ? "adminWebhooks.stoppedManual"
    : h.disabledReason === "failing" ? "adminWebhooks.stoppedFailing"
      : "adminWebhooks.disabled";

// Outbound webhooks (admin only): HMAC-signed events over the SSRF-safe client. The secret is shown once.
// Turning an endpoint off drops its queue. Endpoints failing for about a day are turned off.
export function AdminWebhooksTab() {
  const { t, i18n } = useTranslation();
  const setActive = useSetWebhookActive();
  const hooks = useWebhooks();
  const create = useCreateWebhook();
  const del = useDeleteWebhook();
  const ent = useEntitlements();
  const gate = issuanceGate(ent, "webhooks");
  const [url, setUrl] = useState("");
  // Deleting drops the secret (a re-add mints a new one), so confirm, naming the URL.
  const [deleting, setDeleting] = useState<{ id: string; url: string } | null>(null);
  const [created, setCreated] = useState<WebhookCreated | null>(null);

  const onCreate = () => {
    if (!url.trim()) return;
    create.mutate({ url: url.trim() }, {
      onSuccess: (w) => { setCreated(w); setUrl(""); notify.success(t("toast.saved")); },
      onError: problemToast(t),
    });
  };

  return (
    <SettingsPane width="page" testId="admin-webhooks" title={t("adminWebhooks.title")} description={t("adminWebhooks.body")}>

      {/* On a plan without webhooks the form would fail on submit, so offer the upgrade in its place.
          Endpoints made before a downgrade stay listed below and keep delivering. */}
      {gate === "locked" && (
        <UpgradeNotice kind="entitlement" isAdmin testId="webhooks-upgrade" lever="webhooks"
          title={t("adminWebhooks.lockedTitle")} body={t("adminWebhooks.lockedBody")} />
      )}
      {ent.isError && <LoadFailed testId="webhooks-entitlements-failed" onRetry={() => { void ent.refetch(); }} />}
      {gate === "open" && <SettingsSection heading={t("adminWebhooks.createTitle")}>
        {/* Create button instead of a save bar. A typed but unadded URL still guards navigation. */}
        <FormRow>
          <SettingsField className="min-w-0 flex-1" label={t("adminWebhooks.url")}>
            <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/webhook" data-testid="webhook-url" />
          </SettingsField>
          <Button variant="primary" disabled={!url.trim() || create.isPending} onClick={onCreate} data-testid="webhook-create"><ACTION_ICONS.add size={14} aria-hidden /> {t("adminWebhooks.create")}</Button>
        </FormRow>
        <UnsavedLeaveGuard when={url.trim() !== ""} testId="webhook" />

        {created && (
          <div className={`my-3.5 ${PANEL_ACCENT}`} data-testid="webhook-secret">
            <p className="text-xs text-fg-dim">{t("adminWebhooks.secretOnce")}</p>
            <div className="flex items-center gap-2">
              <code className="flex-1 font-mono text-xs [overflow-wrap:anywhere]">{created.secret}</code>
              <IconButton aria-label={t("adminWebhooks.copy")} data-tip={t("adminWebhooks.copy")} onClick={() => { navigator.clipboard?.writeText(created.secret); notify.success(t("toast.copiedText")); }}>
                <Copy size={14} />
              </IconButton>
            </div>
          </div>
        )}
      </SettingsSection>}

      <SettingsSection heading={t("adminWebhooks.listTitle")}>
        <ListBox data-testid="webhook-list">
          {/* No empty state while loading or after a failed fetch. */}
          <ListState
            query={hooks}
            fallback={[]}
            isEmpty={(list) => list.length === 0}
            loading={null}
            empty={<p className="text-xs text-fg-dim">{t("adminWebhooks.empty")}</p>}
            testId="admin-webhooks-failed"
          >
            {(list) => list.map((h) => (
              <ListRow key={h.id} data-testid="webhook-item">
                <Switch
                  checked={h.active}
                  disabled={setActive.isPending}
                  ariaLabel={t(h.active ? "adminWebhooks.turnOff" : "adminWebhooks.turnOn", { url: h.url })}
                  testId="webhook-toggle"
                  onChange={(active) => setActive.mutate({ id: h.id, active }, { onError: problemToast(t) })}
                />
                {!h.active && <Badge tone="danger" uppercase={h.disabledReason === null} data-testid="webhook-disabled">{t(stoppedKey(h))}</Badge>}
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-mono text-xs">{h.url}</span>
                  {!h.active && h.disabledAt && (
                    <span className="block text-xs text-fg-dim" data-testid="webhook-disabled-detail">
                      {t("adminWebhooks.stoppedOn", { date: new Date(h.disabledAt).toLocaleString(i18n.language) })}
                      {h.lastFailure ? ` ${t("adminWebhooks.lastError", { error: h.lastFailure })}` : ""}
                    </span>
                  )}
                </span>
                {/* Danger-styled with a confirm: the secret cannot be shown again. */}
                <IconButton aria-label={t("adminWebhooks.delete")} data-testid="webhook-delete" variant="danger"
                  onClick={() => setDeleting({ id: h.id, url: h.url })}>
                  <Trash2 size={14} />
                </IconButton>
              </ListRow>
            ))}
          </ListState>
        </ListBox>
      </SettingsSection>
      {/* Delete confirm, naming the URL. */}
      <ConfirmDialog
        open={deleting !== null}
        title={t("adminWebhooks.deleteTitle")}
        message={deleting ? t("adminWebhooks.deleteConfirm", { url: deleting.url }) : ""}
        confirmLabel={t("adminWebhooks.delete")}
        confirmTestId="webhook-delete-confirm"
        onClose={() => setDeleting(null)}
        onConfirm={() => {
          if (deleting) del.mutate(deleting.id, { onSuccess: () => notify.success(t("toast.saved")), onError: problemToast(t) });
          setDeleting(null);
        }}
      />
    </SettingsPane>
  );
}
