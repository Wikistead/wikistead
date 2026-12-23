import { useState } from "react";
import { useTranslation } from "react-i18next";
import { LoadFailed } from "../ui/LoadFailed";
import { DnsRecordTable } from "../ui/DnsRecordTable";
import { Badge } from "../ui/Badge";
import { Trash2 } from "lucide-react";
import {
  useCustomDomains, useCustomDomainFallbackOrigin, useCustomDomainsComingSoon, useAddCustomDomain, useVerifyCustomDomain, useReleaseCustomDomain,
  type CustomDomain,
} from "../data/queries";
import { Button, IconButton } from "../ui/Button";
import { Input } from "../ui/Input";
import { SettingsField } from "../ui/SettingsField";
import { ListRow, ListBox } from "../ui/list-rows";
import { ConfirmDialog } from "../ui/dialogs";
import { UpgradeNotice } from "../ui/UpgradeNotice";
import { disclosureKindFromError } from "../ui/upgrade-affordance";
import { notify } from "../ui/toast";
import { PanelRowsSkeleton, useDelayedFlag } from "../ui/Skeleton";
import { SettingsPane } from "./SettingsShell";
import { notifyProblem, problemToast } from "../data/problem-message";

// Custom domains. Verification can be refused two ways, explained in place:
//   - passkeys_would_be_lost: passkeys are bound to their host. Confirm via `acknowledgePasskeyLoss`.
//   - passkey_stance_blocks_move: a passkey-only tenant would lock everyone out. Change the stance first.

// `not_verified` is the common case (missing record or DNS lag), so its message names the record.
export function verifyErrorCopyKey(code: string | undefined): string {
  // Not confirmable: with passkeys as the only factor, moving hosts locks everyone out.
  if (code === "passkey_stance_blocks_move") return "adminDomains.stanceBlocked";
  if (code === "passkeys_would_be_lost") return "adminDomains.passkeyRetry";
  if (code === "not_verified") return "adminDomains.notVerified";
  // Verifying signs everyone out, so the server requires acknowledgement. The dialog always sends it.
  if (code === "sessions_would_be_lost") return "adminDomains.sessionsBody";
  return "toast.actionFailed";
}

export function AdminDomainsTab() {
  const { t } = useTranslation();
  const domains = useCustomDomains();
  const showDomainsSkeleton = useDelayedFlag(domains.isPending);
  const fallbackOrigin = useCustomDomainFallbackOrigin().data ?? null;
  const comingSoon = useCustomDomainsComingSoon().data === true; // see the notice below
  const add = useAddCustomDomain();
  const verify = useVerifyCustomDomain();
  const release = useReleaseCustomDomain();
  const [input, setInput] = useState("");
  const [pendingVerify, setPendingVerify] = useState<CustomDomain | null>(null);
  const [pendingRelease, setPendingRelease] = useState<string | null>(null);

  const err = domains.error as { code?: string } | null;
  const locked = err?.code === "customDomain_not_entitled";
  const rows = domains.data ?? [];

  const runVerify = (domain: string, acknowledgePasskeyLoss?: boolean) =>
    verify.mutate({ domain, ...(acknowledgePasskeyLoss ? { acknowledgePasskeyLoss } : {}) }, {
      onError: (e) => {
        const key = verifyErrorCopyKey((e as { code?: string })?.code);
        // Other failures fall back to the generic problem message.
        if (key === "toast.actionFailed") notifyProblem(e, t);
        else notify.error(t(key));
      },
    });

  // `locked` comes from an error, which does not exist while pending, so wait before drawing the
  // entitled view to avoid flashing it before the upgrade notice.
  if (domains.isPending) {
    return (
      <SettingsPane width="page" testId="admin-domains" title={t("adminDomains.title")}>
        {showDomainsSkeleton && <PanelRowsSkeleton testid="admin-domains-skeleton" />}
      </SettingsPane>
    );
  }

  if (locked) {
    return (
      <SettingsPane width="page" title={t("adminDomains.title")}>
        <UpgradeNotice kind={disclosureKindFromError(err)} isAdmin testId="domains-upgrade" lever="customDomain"
          title={t("adminDomains.lockedTitle")} body={t("adminDomains.lockedBody")} />
      </SettingsPane>
    );
  }

  return (
    <SettingsPane as="section" width="page" testId="admin-domains" title={t("adminDomains.title")} description={t("adminDomains.body")}>

      {/* When custom domains are not yet available, a notice replaces the add form. Existing rows stay. */}
      {comingSoon ? (
        <div className="mt-5 rounded-md border border-border p-4" data-testid="domains-coming-soon" role="status">
          <p className="text-sm font-medium">{t("adminDomains.comingSoonTitle")}</p>
          <p className="mt-1 text-sm text-fg-dim">{t("adminDomains.comingSoonBody")}</p>
        </div>
      ) : (
      <div className="mt-5 flex flex-wrap items-end gap-2">
        <SettingsField className="min-w-[14rem] flex-1" label={t("adminDomains.domain")}>
          <Input value={input} onChange={(e) => setInput(e.target.value)}
            placeholder="docs.example.com" data-testid="domain-input" />
        </SettingsField>
        <Button data-testid="domain-add" disabled={!input.trim() || add.isPending}
          onClick={() => add.mutate(input.trim(), {
            onSuccess: () => setInput(""),
            onError: problemToast(t),
          })}>
          {t("adminDomains.add")}
        </Button>
      </div>
      )}

      <ListBox className="mt-5" data-testid="domain-list">
        {rows.map((d) => (
          <ListRow key={d.domain} data-testid="domain-item">
            <span className="min-w-0 flex-1">
              <span className="block text-sm [overflow-wrap:anywhere]">{d.domain}</span>
              {/* The TXT record to publish. Host and value are copied separately, as DNS panels take
                  them in separate fields. */}
              {d.status !== "verified" && (
                <DnsRecordTable testId="domain-challenge" hint={t("adminDomains.dnsHint")}
                  record={{ type: t("adminDomains.dnsType"), host: d.challengeRecord, value: d.challengeValue }} />
              )}
              {/* After verification the domain must point at the deployment for the HTTPS certificate.
                  Shown only when the deployment names a target, and never for operator-registered rows. */}
              {d.status === "verified" && fallbackOrigin && d.source !== "shell" && (
                <DnsRecordTable testId="domain-cname" hint={t("adminDomains.cnameHint")} valueCopyLabel={t("adminDomains.copyTarget")}
                  record={{ type: t("adminDomains.cnameType"), host: d.domain, value: fallbackOrigin }} />
              )}
            </span>
            {/* Operator-registered rows belong to the deployment. The tenant does not own them. */}
            {d.source === "shell" && (
              <Badge uppercase data-testid="domain-operator">
                {t("adminDomains.operatorManaged")}
              </Badge>
            )}
            <Badge uppercase data-testid="domain-status">
              {d.status === "verified" ? t("adminDomains.verified") : t("adminDomains.pending")}
            </Badge>
            {d.status !== "verified" && !comingSoon && (
              <Button variant="default" data-testid="domain-verify" disabled={verify.isPending}
                // Verifying signs everyone out, so every verify confirms first.
                onClick={() => setPendingVerify(d)}>
                {t("adminDomains.verify")}
              </Button>
            )}
            {/* Disabled with a tooltip on a wrapper so the control stays visible: Chrome and Safari skip disabled
                controls in hit-testing. */}
            <span className="inline-flex" data-tip={d.source === "shell" ? t("adminDomains.releaseOperator") : undefined}>
              <IconButton aria-label={d.source === "shell" ? t("adminDomains.releaseOperator") : t("adminDomains.release")}
                disabled={d.source === "shell"}
                data-testid="domain-release" variant="danger"
                onClick={() => setPendingRelease(d.domain)}>
                <Trash2 aria-hidden className="h-4 w-4" />
              </IconButton>
            </span>
          </ListRow>
        ))}
        {/* A failed load must not read as "no domains". */}
        {!locked && domains.isError && <LoadFailed testId="admin-domains-failed" onRetry={() => { void domains.refetch(); }} />}
        {rows.length === 0 && !domains.isLoading && !domains.isError && <p className="p-4 text-sm text-fg-dim">{t("adminDomains.empty")}</p>}
      </ListBox>

      {/* Confirming sends acknowledgePasskeyLoss. */}
      <ConfirmDialog
        open={pendingVerify !== null}
        title={pendingVerify && (pendingVerify.passkeysStranded ?? 0) > 0 ? t("adminDomains.passkeyTitle") : t("adminDomains.sessionsTitle")}
        message={!pendingVerify ? ""
          : (pendingVerify.passkeysStranded ?? 0) > 0 ? t("adminDomains.passkeyBody", { count: pendingVerify.passkeysStranded ?? 0 })
          : t("adminDomains.sessionsBody")}
        confirmLabel={t("adminDomains.verify")}
        confirmTestId="domain-verify-confirm"
        onClose={() => setPendingVerify(null)}
        onConfirm={() => {
          if (pendingVerify) runVerify(pendingVerify.domain, true);
          setPendingVerify(null);
        }}
      />

      {/* Releasing stops resolution immediately. Re-adding requires verifying ownership again. */}
      <ConfirmDialog
        open={pendingRelease !== null}
        title={t("adminDomains.releaseTitle")}
        message={pendingRelease ? t("adminDomains.releaseBody", { domain: pendingRelease }) : ""}
        confirmLabel={t("adminDomains.release")}
        confirmTestId="domain-release-confirm"
        onClose={() => setPendingRelease(null)}
        onConfirm={() => {
          if (pendingRelease) release.mutate(pendingRelease, { onError: problemToast(t) });
          setPendingRelease(null);
        }}
      />
    </SettingsPane>
  );
}
