import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronLeft, ChevronRight, Lock } from "lucide-react";
import { useCreateConnection } from "../data/queries";
import { ApiError } from "../data/apiClient";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { Switch } from "../ui/Switch";
import { UpgradeNotice } from "../ui/UpgradeNotice";
import { notify } from "../ui/toast";
import { PresetSteps } from "./PresetGuide";
import {
  ENTRA_TENANT_RE, PRESETS, autheliaClientYaml, issuerFor, presetById,
  type OidcPreset, type Preset, type PresetGroup,
} from "./sign-in-presets";
import { PresetIcon } from "./PresetIcon";

// "Add a sign-in method": pick a provider, then follow its steps. SAML is one configuration per
// workspace, so picking a SAML provider opens the SAML row. Without the SAML entitlement its tiles show a
// lock. Builds without SAML show none.

export type SamlAvailability = "absent" | "locked" | "available";

const GROUPS: { group: PresetGroup; heading: string }[] = [
  { group: "cloud", heading: "signInPresets.groupCloud" },
  { group: "selfHosted", heading: "signInPresets.groupSelfHosted" },
  { group: "custom", heading: "signInPresets.groupCustom" },
];

/** The display name of a preset. */
export function presetName(p: Preset, t: (k: string) => string): string {
  if (p.id === "custom-oidc") return t("signInPresets.customOidc");
  if (p.id === "custom-saml") return t("signInPresets.customSaml");
  return p.name;
}

interface FieldErrors { issuer?: string; entra?: string; clientId?: string; label?: string }

export function AddSignInMethod({
  redirectUri, productName, saml, canTrust, onPickSaml, onCreated, onCancel, onError,
}: {
  redirectUri: string
  productName: string
  saml: SamlAvailability
  /** Only a workspace admin may trust a connection's groups or email addresses. */
  canTrust: boolean
  onPickSaml: (presetId: string) => void
  onCreated: (id: string | undefined) => void
  onCancel: () => void
  onError: (e: unknown) => void
}) {
  const { t } = useTranslation();
  const create = useCreateConnection();
  const [pickedId, setPickedId] = useState<string | null>(null);
  const [lockedPick, setLockedPick] = useState(false);
  const picked = presetById(pickedId);

  if (!picked || picked.protocol !== "oidc") {
    const visible = PRESETS.filter((p) => p.protocol === "oidc" || saml !== "absent");
    return (
      <div className="flex flex-col gap-3 rounded-md border border-border px-3 py-2 text-sm" data-method-row data-testid="admin-connection-form">
        <div className="flex items-center justify-between gap-2">
          <div className="font-medium">{t("signInPresets.pickerTitle")}</div>
          <Button variant="default" size="sm" onClick={onCancel} data-testid="sign-in-preset-cancel">{t("common.cancel")}</Button>
        </div>
        {lockedPick && (
          <UpgradeNotice kind="entitlement" isAdmin testId="sign-in-preset-saml-upgrade" lever="samlSso"
            title={t("adminAuth.samlLockedTitle")} body={t("adminAuth.samlLockedBody")} />
        )}
        {GROUPS.map(({ group, heading }) => {
          const inGroup = visible.filter((p) => p.group === group);
          if (inGroup.length === 0) return null;
          return (
            <section key={group} className="flex flex-col gap-1.5" data-testid={`sign-in-preset-group-${group}`}>
              <h4 className="m-0 text-xs font-medium text-fg-dim">{t(heading)}</h4>
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                {inGroup.map((p) => {
                  const locked = p.protocol === "saml" && saml === "locked";
                  return (
                    <button key={p.id} type="button"
                      className="flex flex-row items-start gap-2 rounded-md border border-border px-3 py-2 text-left hover:bg-panel-2 focus-visible:outline-2"
                      data-testid={`sign-in-preset-${p.id}`} data-locked={locked || undefined}
                      onClick={() => {
                        if (locked) { setLockedPick(true); return; }
                        if (p.protocol === "saml") { onPickSaml(p.id); return; }
                        setPickedId(p.id);
                      }}>
                      <PresetIcon preset={p} />
                      <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
                      <span className="flex w-full items-center gap-1.5">
                        <span className="font-medium">{presetName(p, t)}</span>
                        <span className="rounded border border-border px-1 text-[length:var(--text-xs)] text-fg-dim">{p.protocol === "saml" ? "SAML" : "OIDC"}</span>
                        {locked && (
                          <span className="ml-auto flex items-center gap-1 text-xs text-fg-dim" data-testid={`sign-in-preset-locked-${p.id}`}>
                            <Lock size={12} aria-hidden />{t("adminAuth.method_unentitled")}
                          </span>
                        )}
                      </span>
                      <span className="text-xs text-fg-dim">{t(p.blurb)}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
          );
        })}
      </div>
    );
  }

  return (
    <OidcPresetForm key={picked.id} preset={picked} redirectUri={redirectUri} productName={productName} canTrust={canTrust}
      pending={create.isPending}
      onBack={() => setPickedId(null)} onCancel={onCancel}
      onSubmit={(body, setErrors) => create.mutate(body, {
        onSuccess: (r) => { notify.success(t("adminConnections.created")); onCreated(r?.id); },
        onError: (e) => {
          // A refusal about one field is shown under that field. Others use the list's toasts.
          const code = e instanceof ApiError ? e.code : undefined;
          if (code === "oidc_unreachable") { setErrors({ issuer: t("signInPresets.errUnreachable", { product: productName }) }); return; }
          if (code === "label_required") { setErrors({ label: t("signInPresets.errRequired", { field: t("adminConnections.buttonLabel") }) }); return; }
          onError(e);
        },
      })} />
  );
}

type CreateBody = Parameters<ReturnType<typeof useCreateConnection>["mutate"]>[0];

function OidcPresetForm({
  preset, redirectUri, productName, canTrust, pending, onBack, onCancel, onSubmit,
}: {
  preset: OidcPreset
  redirectUri: string
  productName: string
  canTrust: boolean
  pending: boolean
  onBack: () => void
  onCancel: () => void
  onSubmit: (body: CreateBody, setErrors: (e: FieldErrors) => void) => void
}) {
  const { t } = useTranslation();
  const name = presetName(preset, t);
  const [issuerRaw, setIssuerRaw] = useState("");
  const [entra, setEntra] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  // A non-preset connection needs a button label, which defaults to the IdP's name.
  const [label, setLabel] = useState(preset.serverPreset || preset.id === "custom-oidc" ? "" : preset.name);
  const [groupsClaim, setGroupsClaim] = useState("");
  const [trustGroups, setTrustGroups] = useState(false);
  const [trustEmail, setTrustEmail] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>({});

  const issuer = issuerFor(preset, issuerRaw);
  const needsLabel = !preset.serverPreset;

  const validate = (): FieldErrors => {
    const e: FieldErrors = {};
    if (preset.issuer && !issuer) {
      e.issuer = issuerRaw.trim()
        ? t("signInPresets.errShape", { shape: preset.issuer.shape })
        : t("signInPresets.errRequired", { field: t(preset.issuer.label) });
    }
    if (preset.entraTenant && !ENTRA_TENANT_RE.test(entra.trim())) {
      e.entra = entra.trim() ? t("signInPresets.errEntraTenant") : t("signInPresets.errRequired", { field: t("adminConnections.entraTenantId") });
    }
    if (!clientId.trim()) e.clientId = t("signInPresets.errRequired", { field: t("adminAuth.clientId") });
    if (needsLabel && !label.trim()) e.label = t("signInPresets.errRequired", { field: t("adminConnections.buttonLabel") });
    return e;
  };

  const submit = () => {
    const e = validate();
    setErrors(e);
    if (Object.keys(e).length) return;
    const secret = clientSecret || undefined;
    const base = preset.serverPreset === "google" ? { preset: "google", clientId: clientId.trim(), clientSecret: secret }
      : preset.serverPreset === "microsoft" ? { preset: "microsoft", clientId: clientId.trim(), clientSecret: secret, entraTenantId: entra.trim() }
      : { issuer: issuer!, clientId: clientId.trim(), clientSecret: secret, label: label.trim() };
    onSubmit({ ...base, trustGroups, trustEmail, groupsClaim: groupsClaim.trim() || null }, setErrors);
  };

  const fieldError = (msg: string | undefined, testId: string) =>
    msg ? <span className="text-xs text-destructive" role="alert" data-testid={testId}>{msg}</span> : null;

  return (
    <div className="flex flex-col gap-3 rounded-md border border-border px-3 py-2 text-sm" data-method-row data-testid="admin-connection-form"
      data-preset={preset.id}>
      <div className="flex items-center gap-2">
        <button type="button" className="flex items-center gap-0.5 text-xs text-fg-dim underline-offset-2 hover:underline"
          onClick={onBack} data-testid="sign-in-preset-back">
          <ChevronLeft size={12} aria-hidden />{t("signInPresets.back")}
        </button>
      </div>
      <div className="font-medium">{t("signInPresets.setupTitle", { name })}</div>

      <div className="flex flex-col gap-1">
        <div className="text-xs font-medium">{t("signInPresets.stepInIdp", { name })}</div>
        <PresetSteps preset={preset} name={name}
          values={{ redirectUri, autheliaYaml: preset.id === "authelia" ? autheliaClientYaml(redirectUri, productName) : undefined }} />
      </div>

      <div className="flex flex-col gap-2">
        <div className="text-xs font-medium">{t("signInPresets.stepPasteBack", { name })}</div>
        {preset.issuer && (
          <label className="flex flex-col gap-1 text-xs text-fg-dim">
            {t(preset.issuer.label)}
            <Input inputSize="sm" placeholder={preset.issuer.placeholder} value={issuerRaw} aria-invalid={!!errors.issuer || undefined}
              onChange={(e) => setIssuerRaw(e.target.value)} data-testid="admin-connection-issuer" />
            <span>{t(preset.issuer.hint)}</span>
            {/* The exact issuer that will be saved, including any trailing slash. */}
            {issuer && issuer !== issuerRaw.trim() && (
              <span data-testid="admin-connection-issuer-resolved">{t("signInPresets.issuerResolved", { issuer })}</span>
            )}
            {fieldError(errors.issuer, "admin-connection-issuer-error")}
          </label>
        )}
        {preset.fixedIssuer && (
          <p className="m-0 text-xs text-fg-dim" data-testid="admin-connection-issuer-fixed">{t("signInPresets.issuerFixed", { issuer: preset.fixedIssuer })}</p>
        )}
        {preset.entraTenant && (
          <label className="flex flex-col gap-1 text-xs text-fg-dim">
            {t("adminConnections.entraTenantId")}
            <Input inputSize="sm" placeholder={t("adminConnections.entraPlaceholder")} value={entra} aria-invalid={!!errors.entra || undefined}
              onChange={(e) => setEntra(e.target.value)} data-testid="admin-connection-entra" />
            {fieldError(errors.entra, "admin-connection-entra-error")}
          </label>
        )}
        <label className="flex flex-col gap-1 text-xs text-fg-dim">
          {t("adminAuth.clientId")}
          <Input inputSize="sm" placeholder={t("adminConnections.clientIdPlaceholder")} value={clientId} aria-invalid={!!errors.clientId || undefined}
            onChange={(e) => setClientId(e.target.value)} data-testid="admin-connection-clientid" />
          {fieldError(errors.clientId, "admin-connection-clientid-error")}
        </label>
        <label className="flex flex-col gap-1 text-xs text-fg-dim">
          {t("adminAuth.clientSecret")}
          <Input inputSize="sm" type="password" placeholder={t("adminConnections.secretPlaceholder")} value={clientSecret}
            onChange={(e) => setClientSecret(e.target.value)} data-testid="admin-connection-secret" />
        </label>
        {needsLabel && (
          <label className="flex flex-col gap-1 text-xs text-fg-dim">
            {t("adminConnections.buttonLabel")}
            {/* The placeholder shows the words the sign-in screen would otherwise use. */}
            <Input inputSize="sm" placeholder={t("auth.signInSso")} value={label} aria-invalid={!!errors.label || undefined}
              onChange={(e) => setLabel(e.target.value)} data-testid="admin-connection-label" />
            {fieldError(errors.label, "admin-connection-label-error")}
          </label>
        )}

        <button type="button" className="flex w-fit items-center gap-1 text-xs text-fg-dim underline-offset-2 hover:underline"
          aria-expanded={advanced} aria-controls="admin-connection-form-advanced"
          data-testid="admin-connection-form-advanced-toggle" onClick={() => setAdvanced((v) => !v)}>
          {advanced ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
          {t("signInMethods.advanced")}
        </button>
        {advanced && (
          <div id="admin-connection-form-advanced" className="flex flex-col gap-2" data-testid="admin-connection-form-advanced">
            {/* The groups claim travels with the trust switch. Blank keeps the server default. */}
            <label className="flex flex-col gap-1 text-xs text-fg-dim">
              {t("adminAuth.groupsClaim")}
              <Input inputSize="sm" placeholder={t("adminConnections.groupsClaimPlaceholder")} value={groupsClaim}
                data-testid="admin-connection-groups-claim" onChange={(e) => setGroupsClaim(e.target.value)} />
            </label>
            {/* Both trust flags are explicit and start off. */}
            <label className="flex items-start gap-2 text-xs text-fg-dim">
              <Switch checked={trustGroups} disabled={!canTrust} ariaLabel={t("adminConnections.trustGroups")} testId="admin-connection-trust-groups"
                onChange={setTrustGroups} />
              <span>{t("adminConnections.trustGroups")}<span className="block">{t("adminConnections.trustGroupsHint")}</span></span>
            </label>
            <label className="flex items-start gap-2 text-xs text-fg-dim">
              <Switch checked={trustEmail} disabled={!canTrust} ariaLabel={t("adminConnections.trustEmail")} testId="admin-connection-trust-email"
                onChange={setTrustEmail} />
              <span>{t("adminConnections.trustEmail")}<span className="block">{t("adminConnections.trustEmailHint")}</span></span>
            </label>
            {!canTrust && <p className="m-0 text-xs text-fg-dim" data-testid="admin-connection-trust-admin-only">{t("adminConnections.adminOnly")}</p>}
          </div>
        )}
      </div>

      <p className="m-0 text-xs text-fg-dim">{t("signInPresets.stepAfter")}</p>
      <div className="flex gap-2">
        <Button variant="primary" size="sm" data-testid="admin-connection-save" disabled={pending} onClick={submit}>{t("common.save")}</Button>
        <Button variant="default" size="sm" onClick={onCancel}>{t("common.cancel")}</Button>
      </div>
    </div>
  );
}
