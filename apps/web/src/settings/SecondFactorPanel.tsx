import { PANEL } from "../ui/panel";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ShieldCheck, Trash2, Pencil } from "lucide-react";
import { Button, IconButton } from "../ui/Button";
import { FormRow } from "../ui/FormRow";
import { Input } from "../ui/Input";
import { ListRow, ListBox } from "../ui/list-rows";
import { OneTimeSecret } from "../ui/OneTimeSecret";
import { QrCode } from "../ui/QrCode";
import { LoadFailed } from "../ui/LoadFailed";
import { notify } from "../ui/toast";
import {
  useMyFactors, useStartTotpEnrolment, useConfirmFactor, useRemoveFactor, useRemovePasskeyChallenge,
  useRenameFactor, useStartPasskeyEnrolment, useConfirmPasskey,
} from "../data/queries";
import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { ApiError } from "../data/apiClient";
import { classifyRemovalFailure, classifyEnrolmentFailure } from "./factor-removal-failure";
import { factorKindName, acceptedFactorKinds, browserCanUseFactorKind, factorKindsPhrase } from "./factor-kind";
import { SettingsSection } from "../ui/SettingsSection";

// The signed-in member's own second factors. The server keys every call to the session's subject, so
// other members' factors are not reachable from here. The tenant-wide policy lives in the admin console.
export function SecondFactorPanel() {
  const { t } = useTranslation();
  const factors = useMyFactors();
  const startEnrolment = useStartTotpEnrolment();
  const confirm = useConfirmFactor();
  const remove = useRemoveFactor();
  const removeChallenge = useRemovePasskeyChallenge();
  const startPasskey = useStartPasskeyEnrolment();
  const confirmPasskey = useConfirmPasskey();
  const rename = useRenameFactor();
  const [renaming, setRenaming] = useState<{ id: string; label: string } | null>(null);

  const [pending, setPending] = useState<{ factorId: string; secret: string; uri: string } | null>(null);
  const [code, setCode] = useState("");
  // Removal requires a code from the factor, so the row opens an input instead of a confirm dialog.
  const [removing, setRemoving] = useState<{ id: string; code: string } | null>(null);
  // The factor cap stays reached until something is removed, so it is shown as a persistent note.
  const [atLimit, setAtLimit] = useState(false);

  const onStart = async () => {
    try {
      const res = await startEnrolment.mutateAsync({ label: '' });
      setPending(res);
      setCode("");
    } catch (e) {
      // The server returns 409 past MAX_FACTORS_PER_MEMBER. Match on the error code and not on the message.
      if (e instanceof ApiError && e.code === "factor_limit_reached") {
        setAtLimit(true);
        notify.error(t("account.factorLimit"));
      } else {
        notify.error(t("account.factorStartFailed"));
      }
    }
  };

  const onConfirm = async () => {
    if (!pending) return;
    try {
      await confirm.mutateAsync({ factorId: pending.factorId, code: code.trim() });
      setPending(null); setCode("");
      // Only authenticator apps confirm here. Passkeys finish in `onAddPasskey`.
      notify.success(t("account.factorAdded", { kind: factorKindName("totp", t) }));
    } catch (e) {
      // A server fault is not a wrong code. Don't send the user to retype a correct one.
      notify.error(e instanceof ApiError && e.status >= 500
        ? t("auth.temporarilyUnavailable") : t("account.factorCodeWrong"));
    }
  };

  /**
   * Enrol a passkey. On failure the pending row is removed so it does not count toward the limit.
   */
  const onAddPasskey = async () => {
    // Check before starting, so an unsupported browser does not create a pending row it can never confirm.
    if (!browserCanUseFactorKind("passkey")) { notify.error(t("account.factorKeyUnsupported")); return; }
    let started: { factorId: string; options: Record<string, unknown> } | null = null;
    try {
      started = await startPasskey.mutateAsync({ label: '' });
      if (!started) throw new Error("no options");
      const attestation = await startRegistration({ optionsJSON: started.options as never });
      await confirmPasskey.mutateAsync({ factorId: started.factorId, response: attestation });
      notify.success(t("account.factorAdded", { kind: factorKindName("passkey", t) }));
    } catch (e) {
      if (started) await remove.mutateAsync({ factorId: started.factorId }).catch(() => {});
      // A dismissed prompt, a duplicate key and the cap need different next steps from a failed key.
      switch (classifyEnrolmentFailure(e)) {
        case "limit": setAtLimit(true); return notify.error(t("account.factorLimit"));
        case "already": return notify.error(t("account.factorKeyAlready"));
        case "cancelled": return notify.info(t("account.factorKeyCancelled"));
        default: return notify.error(t("account.factorKeyFailed"));
      }
    }
  };

  /** Give up a passkey by signing with it. */
  const onRemovePasskey = async (id: string) => {
    try {
      const issued = await removeChallenge.mutateAsync(id);
      // `apiFetch` types every body as nullable, so a missing challenge is treated as a failure.
      if (!issued) throw new Error("no challenge");
      const { options } = issued;
      const assertion = await startAuthentication({ optionsJSON: options as never });
      await remove.mutateAsync({ factorId: id, passkey: assertion });
      notify.success(t("account.factorRemoved", { kind: factorKindName("passkey", t) }));
    } catch (e) {
      // Only the "key" case means the key itself failed. The others never reached it.
      switch (classifyRemovalFailure(e)) {
        case "cancelled": return notify.info(t("account.factorRemoveCancelled"));
        case "lastAdmin": return notify.error(t("account.factorLastAdmin"));
        case "key": return notify.error(t("account.factorKeyFailed"));
        default: return notify.error(t("account.factorRemoveFailed"));
      }
    }
  };

  // Removes a code-verified factor or an unconfirmed row of any kind, so the kind comes from the row.
  const onRemove = async (id: string, kind: string, confirmed: boolean) => {
    try {
      await remove.mutateAsync({ factorId: id, code: confirmed ? removing?.code.trim() : undefined });
      setRemoving(null);
      notify.success(t("account.factorRemoved", { kind: factorKindName(kind, t) }));
    } catch (e) {
      // The last admin's factor cannot be removed while the policy is on. Don't report a wrong code.
      if (e instanceof ApiError && e.code === "last_admin_factor") {
        notify.error(t("account.factorLastAdmin"));
      } else if (e instanceof ApiError && e.status >= 500) {
        notify.error(t("auth.temporarilyUnavailable"));
      } else {
        notify.error(t("account.factorCodeWrong"));
      }
    }
  };

  const onRename = async () => {
    if (!renaming) return;
    try {
      await rename.mutateAsync({ factorId: renaming.id, label: renaming.label.trim() });
      setRenaming(null);
      notify.success(t("account.factorRenamed"));
    } catch {
      notify.error(t("account.factorRenameFailed"));
    }
  };

  const list = factors.data?.factors ?? [];
  // Add buttons are offered only for kinds the tenant accepts and this browser supports. Existing rows
  // stay listed. This is UI convenience, and the server still decides what counts.
  const stance = factors.data?.stance ?? null;
  // `stance` is null while loading too, so offer nothing until data arrives. Gating on `data` keeps the
  // buttons during a refetch.
  const stanceKnown = factors.data != null;
  // Second factors only apply to password sign-in. Others see a note but keep their rows for removal.
  const appliesToMe = factors.data?.appliesToMe !== false;
  const canAdd = (kind: string) => stanceKnown && appliesToMe && acceptedFactorKinds(stance).includes(kind) && browserCanUseFactorKind(kind);
  // Plain props. A component declared in render would remount the inputs on every keystroke.
  const section = {
    icon: ShieldCheck,
    heading: t("account.factorsTitle"),
    testId: "second-factor-panel",
    description: appliesToMe
      ? t("account.factorsDesc", { kinds: factorKindsPhrase(acceptedFactorKinds(stance), t, "presented") })
      : <span data-testid="factor-managed-by-idp">{t("account.factorsManagedByIdp")}</span>,
  };

  // A failed read must not look like "no factors enrolled", so the whole panel shows the error.
  if (factors.isError) {
    return (
      <SettingsSection icon={section.icon} heading={section.heading} testId={section.testId}>
        <LoadFailed testId="second-factor-failed" onRetry={() => { void factors.refetch(); }} />
      </SettingsSection>
    );
  }

  if (!appliesToMe && list.length === 0) return <SettingsSection {...section} />;

  return (
    <SettingsSection {...section}>
      {list.length > 0 && (
        <ListBox className="mb-3" data-testid="factor-list">
          {list.map((f) => (
            <ListRow key={f.id} data-testid="factor-row">
              {/* `flex-none` keeps the icon from shrinking when the remove inputs open in this row. */}
              <ShieldCheck size={16} aria-hidden className="flex-none text-fg-dim" />
              {renaming?.id === f.id ? (
                <>
                  <Input value={renaming.label} onChange={(e) => setRenaming({ id: f.id, label: e.target.value })}
                    aria-label={t("account.factorRename")} data-testid="factor-rename-input"
                    onKeyDown={(e) => { if (e.key === "Enter") void onRename(); if (e.key === "Escape") setRenaming(null); }} />
                  <Button variant="primary" size="sm" data-testid="factor-rename-save"
                    disabled={rename.isPending} onClick={() => void onRename()}>
                    {t("account.factorRenameSave")}
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => setRenaming(null)}>{t("common.cancel")}</Button>
                </>
              ) : (
              <span className="min-w-0 flex-1 truncate" data-testid="factor-label">
                {/* Enrolments start unnamed, so an unnamed row shows its kind. */}
                {f.label || factorKindName(f.kind, t)}
                {/* A named row also shows its kind, since the list mixes kinds. */}
                {f.label && (
                  <span className="ml-2 text-xs text-fg-dim" data-testid="factor-kind-mark">
                    {factorKindName(f.kind, t)}
                  </span>
                )}
                {/* Unconfirmed rows count toward the cap, so they stay visible and removable. */}
                {!f.confirmedAt && (
                  <span className="ml-2 text-xs text-fg-dim" data-testid="factor-pending-mark">
                    {t("account.factorUnfinished")}
                  </span>
                )}
                {/* A factor the workspace no longer accepts is kept but marked as not counting. The
                    server computes `counts` from the tenant's stance and the host. */}
                {f.confirmedAt && f.counts === false && (
                  <span className="ml-2 rounded bg-panel-2 px-1.5 py-px text-[length:var(--text-xs)] text-[var(--state-warning-fg)]"
                    data-testid="factor-not-counted" data-tip={t("account.factorNotCountedTip")}>
                    {t("account.factorNotCounted")}
                  </span>
                )}
              </span>
              )}
              {renaming?.id !== f.id && removing?.id !== f.id && (
                <IconButton aria-label={t("account.factorRename")} data-testid="factor-rename"
                  className="flex-none" onClick={() => setRenaming({ id: f.id, label: f.label ?? "" })}>
                  <Pencil size={14} aria-hidden />
                </IconButton>
              )}
              {removing?.id === f.id ? (
                /* FormRow aligns the labelled field with its buttons. ListRow would centre them. */
                <FormRow>
                  <label className="flex flex-col gap-1 text-xs text-fg-dim">
                    {t("account.factorCode")}
                    <Input value={removing.code} onChange={(e) => setRemoving({ id: f.id, code: e.target.value })}
                      placeholder={t("account.factorCodePlaceholder")}
                      inputMode="numeric" data-testid="factor-remove-code" />
                  </label>
                  {/* Disabled while pending so a second click cannot send the delete twice. */}
                  <Button variant="danger" size="sm" data-testid="factor-remove-confirm"
                    disabled={!removing.code.trim() || remove.isPending} onClick={() => void onRemove(f.id, f.kind, true)}>
                    {t("account.factorRemove")}
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => setRemoving(null)}>{t("common.cancel")}</Button>
                </FormRow>
              ) : renaming?.id === f.id ? null : (
                /* One remove button for every kind. The kind decides what is asked next. */
                <IconButton aria-label={t("account.factorRemove")} data-testid="factor-remove" className="flex-none"
                  variant="danger"
                  disabled={remove.isPending || removeChallenge.isPending}
                  onClick={() => {
                    // Unconfirmed rows guard nothing, so they are removed without proof.
                    if (!f.confirmedAt) return void onRemove(f.id, f.kind, false);
                    if (f.kind === "passkey") return void onRemovePasskey(f.id);
                    setRemoving({ id: f.id, code: "" });
                  }}>
                  <Trash2 size={14} aria-hidden />
                </IconButton>
              )}
            </ListRow>
          ))}
        </ListBox>
      )}

      {atLimit && (
        <p className="mb-2 text-xs text-[var(--danger)]" data-testid="factor-limit-note">{t("account.factorLimit")}</p>
      )}

      {pending ? (
        <div className={`flex flex-col gap-2 ${PANEL}`} data-testid="factor-enrolling">
          <p className="text-xs text-fg-dim">{t("account.factorScanHint")}</p>
          {/* The server-built URI, used as-is so the QR code and the typed secret always match. */}
          <QrCode value={pending.uri} testId="factor-qr" />
          <OneTimeSecret value={pending.secret} testId="factor-secret" grouped note={t("account.factorSecretNote")} />
          {/* Hidden copy of the QR payload so tests can complete enrolment without scanning. */}
          <span hidden data-testid="factor-uri">{pending.uri}</span>
          <FormRow>
            <label className="flex flex-col gap-1 text-xs text-fg-dim">
              {t("account.factorCode")}
              <Input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric"
                placeholder={t("account.factorCodePlaceholder")}
                data-testid="factor-confirm-code" />
            </label>
            <Button variant="primary" disabled={!code.trim() || confirm.isPending}
              onClick={() => void onConfirm()} data-testid="factor-confirm">{t("account.factorConfirm")}</Button>
            {/* Cancel deletes the pending row so abandoned starts do not count toward the limit. */}
            <Button variant="ghost" data-testid="factor-cancel"
              onClick={() => { void remove.mutateAsync({ factorId: pending.factorId }).catch(() => {}); setPending(null); setCode(""); }}>
              {t("common.cancel")}
            </Button>
          </FormRow>
        </div>
      ) : (
        /* No name field before enrolling, since factors are named afterwards from the row. */
        <FormRow>
          {canAdd("totp") && (
            <Button variant="primary" disabled={startEnrolment.isPending || atLimit}
              onClick={() => void onStart()} data-testid="factor-add">{t("account.factorAdd")}</Button>
          )}
          {canAdd("passkey") && (
            <Button variant={canAdd("totp") ? "default" : "primary"}
              disabled={startPasskey.isPending || confirmPasskey.isPending || atLimit}
              onClick={() => void onAddPasskey()} data-testid="factor-add-passkey">{t("account.factorAddPasskey")}</Button>
          )}
        </FormRow>
      )}
    </SettingsSection>
  );
}
