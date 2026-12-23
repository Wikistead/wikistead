import { useEffect, useRef, useState } from "react";
import { ListRow, ListBox } from "../ui/list-rows";
import { useTranslation } from "react-i18next";
import {
  useEnrollment, useSetEnrollPolicy, useAddEnrollDomain, useVerifyEnrollDomain, useRemoveEnrollDomain,
  useAdminConnections, useLoginMethods,
  type AdminConnectionDTO, type LoginMethodsDTO,
} from "../data/queries";
import { Button, IconButton } from "../ui/Button";
import { RadioGroup } from "../ui/RadioGroup";
import { Input } from "../ui/Input";
import { Badge } from "../ui/Badge";
import { ChipInput } from "../ui/ChipInput";
import { ConfirmDialog } from "../ui/dialogs";
import { DnsRecordTable } from "../ui/DnsRecordTable";
import { NoticeBand } from "../ui/NoticeBand";
import { SettingsSection } from "../ui/SettingsSection";
import { SettingsField } from "../ui/SettingsField";
import { notify } from "../ui/toast";
import { LoadFailed } from "../ui/LoadFailed";
import { Trash2 } from "lucide-react";
import { problemToast } from "../data/problem-message";
import { ACTION_ICONS } from "../components/ui/action-icons";

// Sign-in methods open to accounts this workspace does not own. Under `open` each becomes a member and
// takes a seat. Microsoft is always scoped to one Entra tenant and a custom OIDC connection's reach is
// unknown, so neither is listed. `null` is an unnamed platform sign-in.
export function publicSignInDoors(
  connections: Pick<AdminConnectionDTO, "preset" | "enabled">[] | undefined,
  methods: LoginMethodsDTO["methods"] | undefined,
): (string | null)[] {
  const out: (string | null)[] = [];
  if ((connections ?? []).some((c) => c.enabled && c.preset === "google")) out.push("Google");
  const platform = methods?.["platform-oidc"];
  if (platform?.effective) out.push(platform.label?.trim() || null);
  return out;
}

// Who a successful login auto-enrols. `domain` requires DNS-verified ownership, and `groups` intersects an
// allow-list with the groups claim. `open` sits under Advanced and, with a public sign-in method enabled,
// lets anyone join and consume seats, so picking it asks first.
export function AdminEnrollmentSection() {
  const { t, i18n } = useTranslation();
  const enrollment = useEnrollment();
  // If the fetch failed, Save must not overwrite the stored config with the default form state.
  const loadFailed = enrollment.isError;
  const setPolicy = useSetEnrollPolicy();
  const addDomain = useAddEnrollDomain();
  const verifyDomain = useVerifyEnrollDomain();
  const removeDomain = useRemoveEnrollDomain();
  // Read only to word the `open` warning. The sign-in methods section above owns both lists.
  const connections = useAdminConnections();
  const loginMethods = useLoginMethods();

  const [policy, setPolicyValue] = useState("invite_only");
  const [groups, setGroups] = useState<string[]>([]);
  const [newDomain, setNewDomain] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [pendingRemove, setPendingRemove] = useState<string | null>(null);

  // Seed the form once. A refetch after adding a domain must not reset in-progress edits.
  const data = enrollment.data;
  const seeded = useRef(false);
  useEffect(() => {
    if (!data || seeded.current) return;
    seeded.current = true;
    setPolicyValue(data.policy);
    setGroups(data.allowedGroups);
    // A stored `open` is shown outside the disclosure so it stays visible.
    if (data.policy === "open") setAdvancedOpen(true);
  }, [data]);

  const doors = publicSignInDoors(connections.data, loginMethods.data?.methods)
    .map((d) => d ?? t("adminEnroll.platformDoor"));
  const doorList = new Intl.ListFormat(i18n.language, { type: "conjunction" }).format(doors);
  // Fail closed: if either list could not be read, warn in general terms.
  const doorsUnknown = connections.isError || loginMethods.isError;
  const warnOpen = doorsUnknown || doors.length > 0;
  // Loading counts as unknown for the confirm, but not for the banner, which would otherwise flash.
  const askBeforeOpen = warnOpen || connections.isPending || loginMethods.isPending;
  const warningBody = doorsUnknown ? t("adminEnroll.openWarningUnknown") : t("adminEnroll.openWarning", { doors: doorList });

  const onSave = () => {
    if (loadFailed) return;
    const allowedGroups = groups.map((g) => g.trim()).filter(Boolean);
    setPolicy.mutate({ policy, allowedGroups }, {
      onSuccess: () => notify.success(t("toast.saved")),
      onError: problemToast(t),
    });
  };
  const onAddDomain = () => {
    const d = newDomain.trim();
    if (!d) return;
    addDomain.mutate(d, {
      onSuccess: () => { notify.success(t("toast.saved")); setNewDomain(""); },
      onError: problemToast(t, "adminEnroll.domainAddFailed"),
    });
  };
  const onVerify = (domain: string) => {
    verifyDomain.mutate(domain, {
      onSuccess: () => notify.success(t("adminEnroll.verified")),
      onError: problemToast(t, "adminEnroll.verifyFailed"),
    });
  };
  // Picking `open` while a public sign-in method is enabled asks first.
  const pickPolicy = (next: string) => {
    if (next === "open" && policy !== "open" && askBeforeOpen) { setConfirmOpen(true); return; }
    setPolicyValue(next);
  };

  const available = data?.policies ?? ["open", "domain", "groups", "invite_only"];
  const toOption = (p: string) => ({ value: p, label: t(`adminEnroll.policy_${p}`), description: t(`adminEnroll.policyHint_${p}`) });
  const mainOptions = available.filter((p) => p !== "open").map(toOption);
  const offersOpen = available.includes("open");

  return (
    // The list above is not a SettingsSection, so SETTINGS_SECTION_GAP's sibling rule does not apply.
    <SettingsSection heading={t("adminEnroll.title")} description={t("adminEnroll.body")} testId="admin-enrollment"
      className="mt-8 border-t border-border pt-6">
      {/* As in AdminModerationTab, a failed load reads as a failure instead of a form
          quietly ready to overwrite the stored policy with its default seed. */}
      {loadFailed && <LoadFailed testId="admin-enrollment-failed" onRetry={() => { void enrollment.refetch(); }} />}

      <p className="mb-1.5 mt-3.5 text-sm text-foreground">{t("adminEnroll.policyLabel")}</p>
      {/* A card radiogroup for the per-option descriptions. Test-ids are enroll-policy-<value>. */}
      <RadioGroup
        variant="card"
        value={policy}
        onChange={pickPolicy}
        ariaLabel={t("adminEnroll.policyLabel")}
        testId="enroll-policy"
        disabled={loadFailed}
        options={mainOptions}
      />

      {offersOpen && (
        <details className="mt-3 text-sm" open={advancedOpen} data-testid="enroll-advanced"
          onToggle={(e) => setAdvancedOpen((e.currentTarget as HTMLDetailsElement).open)}>
          <summary className="cursor-pointer select-none text-fg-dim hover:text-foreground">{t("adminEnroll.advanced")}</summary>
          <div className="mt-2">
            {warnOpen && (
              <NoticeBand kind="danger" className="mb-2" testId="enroll-open-warning"
                title={t("adminEnroll.openWarningTitle")}>
                {warningBody}
              </NoticeBand>
            )}
            <RadioGroup
              variant="card"
              value={policy}
              onChange={pickPolicy}
              ariaLabel={t("adminEnroll.advanced")}
              testId="enroll-policy"
              disabled={loadFailed}
              options={[toOption("open")]}
            />
          </div>
        </details>
      )}

      {policy === "groups" && (
        <SettingsField className="mt-4" label={t("adminEnroll.groupsLabel")} hint={t("adminEnroll.groupsHint")}>
          {(field) => (
            <ChipInput {...field} value={groups} onChange={setGroups} testId="enroll-groups" disabled={loadFailed}
              placeholder="engineering" listLabel={t("adminEnroll.groupsLabel")}
              chipRemoveLabel={(group) => t("adminEnroll.removeGroup", { group })} />
          )}
        </SettingsField>
      )}

      <div className="mt-4">
        <Button variant="primary" size="sm" disabled={setPolicy.isPending || loadFailed} onClick={onSave} data-testid="enroll-save">{t("common.save")}</Button>
      </div>

      {policy === "domain" && (
        <div className="mt-5">
          <div className="flex flex-wrap items-end gap-2">
            <SettingsField className="min-w-[14rem] flex-1" label={t("adminEnroll.domainsLabel")}>
              <Input value={newDomain} onChange={(e) => setNewDomain(e.target.value)} placeholder="corp.example.com" data-testid="enroll-domain-input" disabled={loadFailed} />
            </SettingsField>
            <Button variant="default" disabled={addDomain.isPending || loadFailed} onClick={onAddDomain} data-testid="enroll-domain-add"><ACTION_ICONS.add size={14} aria-hidden /> {t("adminEnroll.addDomain")}</Button>
          </div>
          <ListBox className="mt-2 text-sm" data-testid="enroll-domain-list">
            {(data?.domains ?? []).map((d) => (
              <ListRow key={d.domain} data-testid="enroll-domain-item">
                <span className="min-w-0 flex-1">
                  <span className="block text-sm [overflow-wrap:anywhere]">{d.domain}</span>
                  {/* Same record display as Custom domains. */}
                  {!d.verified && (
                    <DnsRecordTable testId="enroll-domain-challenge" hint={t("adminDomains.dnsHint")}
                      record={{ type: t("adminDomains.dnsType"), host: d.challengeRecord, value: d.challengeValue }} />
                  )}
                </span>
                <Badge uppercase data-testid="enroll-domain-status">
                  {d.verified ? t("adminDomains.verified") : t("adminDomains.pending")}
                </Badge>
                {!d.verified && <Button variant="default" disabled={verifyDomain.isPending} onClick={() => onVerify(d.domain)} data-testid="enroll-domain-verify">{t("adminDomains.verify")}</Button>}
                <IconButton variant="danger" aria-label={t("adminEnroll.removeDomain")} data-testid="enroll-domain-remove"
                  onClick={() => setPendingRemove(d.domain)}>
                  <Trash2 aria-hidden className="h-4 w-4" />
                </IconButton>
              </ListRow>
            ))}
          </ListBox>
        </div>
      )}

      <ConfirmDialog
        open={confirmOpen}
        tone="danger"
        title={t("adminEnroll.openConfirmTitle")}
        message={doorsUnknown || !warnOpen ? t("adminEnroll.openWarningUnknown") : t("adminEnroll.openConfirmBody", { doors: doorList })}
        confirmLabel={t("adminEnroll.openConfirm")}
        confirmTestId="enroll-open-confirm"
        onClose={() => setConfirmOpen(false)}
        onConfirm={() => { setPolicyValue("open"); setConfirmOpen(false); }}
      />

      {/* Removing a verified domain stops joins at once, and re-adding needs a new TXT value. */}
      <ConfirmDialog
        open={pendingRemove !== null}
        title={t("adminEnroll.removeDomainTitle")}
        message={pendingRemove ? t("adminEnroll.removeDomainBody", { domain: pendingRemove }) : ""}
        confirmLabel={t("adminEnroll.removeDomain")}
        confirmTestId="enroll-domain-remove-confirm"
        onClose={() => setPendingRemove(null)}
        onConfirm={() => {
          if (pendingRemove) removeDomain.mutate(pendingRemove, { onError: problemToast(t) });
          setPendingRemove(null);
        }}
      />
    </SettingsSection>
  );
}
