import { useState } from "react";
import { useTranslation } from "react-i18next";
import { LoadFailed } from "../ui/LoadFailed";
import { useScimTokens, useCreateScimToken, useRevokeScimToken, type ScimTokenCreated } from "../data/queries";
import { Button, IconButton } from "../ui/Button";
import { Trash2 } from "lucide-react";
import { Input } from "../ui/Input";
import { ListRow, ListBox } from "../ui/list-rows";
import { ConfirmDialog } from "../ui/dialogs";
import { OneTimeSecret } from "../ui/OneTimeSecret";
import { UpgradeNotice } from "../ui/UpgradeNotice";
import { disclosureKindFromError } from "../ui/upgrade-affordance";
import { relTime } from "../ui/relative-time";
import { notify } from "../ui/toast";
import { PanelRowsSkeleton, useDelayedFlag } from "../ui/Skeleton";
import { SettingsPane } from "./SettingsShell";
import { PANEL } from "../ui/panel";
import { FormRow } from "../ui/FormRow";
import { SettingsField } from "../ui/SettingsField";
import { SettingsSection } from "../ui/SettingsSection";
import { UnsavedLeaveGuard } from "./UnsavedLeaveGuard";
import { problemToast } from "../data/problem-message";
import { ACTION_ICONS } from "../components/ui/action-icons";

// The SCIM setup surface: mints the bearer token an IdP needs (the plaintext is returned exactly
// once) and lists and revokes existing tokens.
//
// Shown only when the server lists the `scim` admin surface. A workspace below the entitled plan sees an upgrade notice.
export function AdminScimTab() {
  const { t, i18n } = useTranslation();
  const tokens = useScimTokens();
  const showScimSkeleton = useDelayedFlag(tokens.isPending);
  const create = useCreateScimToken();
  const revoke = useRevokeScimToken();
  const [name, setName] = useState("");
  const [created, setCreated] = useState<ScimTokenCreated | null>(null);
  const [pendingRevoke, setPendingRevoke] = useState<{ id: string; name: string } | null>(null);

  const err = tokens.error as { code?: string } | null;
  const locked = err?.code === "scim_not_entitled";
  const rows = tokens.data ?? [];

  // The URL pasted into the IdP: /scim/v2 at the origin root (no /api prefix), as SCIM clients expect.
  const baseUrl = typeof window === "undefined" ? "/scim/v2" : `${window.location.origin}/scim/v2`;

  const onCreate = () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    create.mutate(trimmed, {
      onSuccess: (r) => { setCreated(r); setName(""); },
      onError: problemToast(t),
    });
  };

  // `locked` comes from an error, so wait before drawing the entitled view or it flashes before the
  // upgrade notice. Same guard as AdminSamlSection.tsx.
  if (tokens.isPending) {
    return (
      <SettingsPane width="page" testId="admin-scim" title={t("adminScim.title")}>
        {showScimSkeleton && <PanelRowsSkeleton testid="admin-scim-skeleton" />}
      </SettingsPane>
    );
  }

  // Entitlement loss offers an upgrade, but authz loss does not. The tab is admin-only, so isAdmin
  // always holds here. Rendered inside the pane so the notice keeps the tab's width.
  if (locked) {
    return (
      <SettingsPane width="page" title={t("adminScim.title")}>
        <UpgradeNotice kind={disclosureKindFromError(err)} isAdmin testId="scim-upgrade" lever="scim" title={t("adminScim.lockedTitle")} body={t("adminScim.lockedBody")} />
      </SettingsPane>
    );
  }

  return (
    <SettingsPane as="section" width="page" testId="admin-scim" title={t("adminScim.title")} description={t("adminScim.body")}>

      {/* The base URL first: it is the first thing SCIM setup needs. */}
      <SettingsSection heading={t("adminScim.endpoint")}>
        <code className={`block break-all text-sm ${PANEL}`} data-testid="scim-base-url">{baseUrl}</code>
      </SettingsSection>

      <SettingsSection heading={t("adminScim.tokensTitle")}>
        {/* Create button instead of a save bar. A typed but unissued name still guards navigation. */}
        <FormRow>
          <SettingsField className="min-w-0 flex-1" label={t("adminScim.tokenName")}>
            <Input value={name} onChange={(e) => setName(e.target.value)} data-testid="scim-token-name" />
          </SettingsField>
          <Button onClick={onCreate} disabled={!name.trim() || create.isPending} data-testid="scim-token-create">
            <ACTION_ICONS.add size={14} aria-hidden /> {t("adminScim.create")}
          </Button>
        </FormRow>
        <UnsavedLeaveGuard when={name.trim() !== ""} testId="scim-token" />

        {created && <OneTimeSecret value={created.plaintext} testId="scim-token-plaintext" />}

        <ListBox className="mt-4" data-testid="scim-token-list">
          {rows.map((k) => (
            <ListRow key={k.id} data-testid="scim-token-item">
              <span className="min-w-0 flex-1 text-sm [overflow-wrap:anywhere]">{k.name}</span>
              <span className="flex-none font-mono text-xs text-fg-dim">{k.tokenPrefix}…</span>
              {/* Shows whether the IdP has ever connected. */}
              <span className="flex-none text-xs text-fg-dim" data-testid="scim-token-last-used">
                {k.lastUsedAt ? relTime(k.lastUsedAt, i18n.language).rel : t("adminScim.neverUsed")}
              </span>
              <IconButton aria-label={t("adminScim.revoke")} data-testid="scim-token-revoke" variant="danger"
                onClick={() => setPendingRevoke({ id: k.id, name: k.name })}>
                <Trash2 aria-hidden className="h-4 w-4" />
              </IconButton>
            </ListRow>
          ))}
          {/* A failed fetch must not render as "no tokens". */}
          {tokens.isError && <LoadFailed testId="admin-scim-failed" onRetry={() => { void tokens.refetch(); }} />}
          {rows.length === 0 && !tokens.isLoading && !tokens.isError && <p className="p-4 text-sm text-fg-dim">{t("adminScim.empty")}</p>}
        </ListBox>
      </SettingsSection>

      {/* Revoking breaks a running sync, so confirm and name the token. */}
      <ConfirmDialog
        open={pendingRevoke !== null}
        title={t("adminScim.revokeTitle")}
        message={pendingRevoke ? t("adminScim.revokeBody", { name: pendingRevoke.name }) : ""}
        confirmLabel={t("adminScim.revoke")}
        confirmTestId="scim-token-revoke-confirm"
        onClose={() => setPendingRevoke(null)}
        onConfirm={() => {
          if (pendingRevoke) revoke.mutate(pendingRevoke.id, { onError: problemToast(t) });
          setPendingRevoke(null);
        }}
      />
    </SettingsPane>
  );
}
