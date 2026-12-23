import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useImportSamlMetadata, useTenantSaml, useUpdateTenantSaml, type TenantSamlDTO } from "../data/queries";
import { ApiError } from "../data/apiClient";
import { downloadSamlSpMetadata } from "../data/exportApi";
import { useSession } from "../session/SessionProvider";
import { Button } from "../ui/Button";
import { CopyButton } from "../ui/CopyButton";
import { Input } from "../ui/Input";
import { Switch } from "../ui/Switch";
import { Select } from "../ui/Select";
import { PresetSteps } from "./PresetGuide";
import { namedSamlPresets, presetById } from "./sign-in-presets";
import { notify } from "../ui/toast";
import { UpgradeNotice } from "../ui/UpgradeNotice";
import { disclosureKindFromError } from "../ui/upgrade-affordance";
import { PanelRowsSkeleton, useDelayedFlag } from "../ui/Skeleton";
import { PANEL } from "../ui/panel";
import { useSettledSaml, type SettledSaml } from "./saml-settled";
import type { SamlSectionState } from "./saml-settled";
import { ACTION_ICONS } from "../components/ui/action-icons";

const label = "mb-1 mt-3.5 block text-sm text-fg-dim";
const step = "mb-1 mt-5 text-sm font-medium";

// A server without SAML routes answers 404 and this renders nothing. An unentitled plan answers 403
// and shows UpgradeNotice. The IdP signing certificate is write-only.
export { samlSectionState, type SamlSectionState } from "./saml-settled";

/**
 * This workspace's SAML service-provider values, derived from the current origin. The entity ID is
 * the metadata URL, which an IdP can fetch.
 */
export function samlSpDefaults(origin: string): { spEntityId: string; acsUrl: string; metadataUrl: string } {
  const o = origin.replace(/\/$/, "");
  return { spEntityId: `${o}/auth/saml/metadata`, acsUrl: `${o}/auth/saml/acs`, metadataUrl: `${o}/auth/saml/metadata` };
}

/**
 * The i18n key for a refused SAML save, by error code. Shared with the sign-in methods row switch.
 * Callers handle confirm_required / members_stranded before calling this.
 */
export function samlSaveErrorKey(code: string | undefined): string {
  switch (code) {
    case "saml_cert_required": return "adminAuth.samlCertRequired";
    case "saml_fields_required": return "adminSaml.fieldsRequired";
    case "login_lockout": return "adminConnections.lockoutRefused";
    case "saml_not_entitled": return "adminAuth.samlLockedTitle";
    default: return "adminSaml.saveFailed";
  }
}

/** The i18n key for a refused metadata import, by code. */
export function samlImportErrorKey(code: string | undefined): string {
  switch (code) {
    case "saml_metadata_too_large": return "adminSaml.importTooLarge";
    case "saml_metadata_no_idp":
    case "saml_metadata_ambiguous": return "adminSaml.importNoIdp";
    case "saml_metadata_no_redirect_sso": return "adminSaml.importNoRedirect";
    case "saml_metadata_no_cert": return "adminSaml.importNoCert";
    case "invalid_url":
    case "scheme_blocked":
    case "ssrf_blocked":
    case "dns_unresolved": return "adminSaml.importUrlRefused";
    case "saml_metadata_fetch_failed": return "adminSaml.importFetchFailed";
    default: return "adminSaml.importInvalid";
  }
}

/** Pasted text that starts with `<` is the XML itself. Anything else is taken as the metadata URL. */
export function metadataImportBody(raw: string): { url: string } | { xml: string } {
  const v = raw.trim();
  return v.startsWith("<") ? { xml: v } : { url: v };
}

function ReadOnlyValue({ label: name, value, testId }: { label: string; value: string; testId: string }) {
  const { t } = useTranslation();
  return (
    <div className="mt-2">
      <div className="text-xs text-fg-dim">{name}</div>
      <div className="mt-0.5 flex items-center gap-1">
        <code className="min-w-0 flex-1 break-all rounded-md border border-border px-2 py-1 font-mono text-xs" data-testid={testId}>{value}</code>
        <CopyButton value={value} testId={`${testId}-copy`} label={t("adminSaml.copy", { name })} />
      </div>
    </div>
  );
}

/**
 * `askFirst` opens the sign-in methods list's confirmation dialog for confirm_required /
 * members_stranded and returns true when it did.
 */
export function AdminSamlSection({ askFirst, settled: given, preset: initialPreset = null }: {
  askFirst?: (e: unknown, retry: () => void) => boolean
  /** The SAML provider picked in the add flow, whose steps open first. Changeable here. */
  preset?: string | null
  /** The list's settled read, passed in so the query is not observed twice. */
  settled?: SettledSaml | null
} = {}) {
  const { t } = useTranslation();
  const { token } = useSession();
  const saml = useTenantSaml(given === undefined);
  const own = useSettledSaml(saml);
  const settled = given === undefined ? own : given;
  const update = useUpdateTenantSaml();
  const importMetadata = useImportSamlMetadata();

  const [idpEntityId, setIdpEntityId] = useState("");
  const [ssoUrl, setSsoUrl] = useState("");
  const [idpCert, setIdpCert] = useState(""); // write-only: blank keeps the stored cert
  // Overrides of the SP values. Blank means the derived default.
  const [spEntityOverride, setSpEntityOverride] = useState("");
  const [acsOverride, setAcsOverride] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [metadataSource, setMetadataSource] = useState("");
  const [attrEmail, setAttrEmail] = useState("");
  const [attrName, setAttrName] = useState("");
  const [attrGroups, setAttrGroups] = useState("");
  const [enabled, setEnabled] = useState(false);
  const [trustEmail, setTrustEmail] = useState(false); // see the trust-email switch below
  const [presetId, setPresetId] = useState<string | null>(initialPreset);
  useEffect(() => { if (initialPreset) setPresetId(initialPreset); }, [initialPreset]);
  const guide = presetById(presetId);
  const samlGuide = guide?.protocol === "saml" ? guide : undefined;

  const defaults = samlSpDefaults(typeof window === "undefined" ? "" : window.location.origin);
  const data = settled?.state.kind === "form" ? settled.state.data : undefined;
  useEffect(() => {
    if (!data) return;
    setIdpEntityId(data.idpEntityId); setSsoUrl(data.ssoUrl);
    // Keep a stored override visible so the value shown is the one the IdP was given.
    const spOverride = data.spEntityId && data.spEntityId !== defaults.spEntityId ? data.spEntityId : "";
    const acs = data.acsUrl && data.acsUrl !== defaults.acsUrl ? data.acsUrl : "";
    setSpEntityOverride(spOverride); setAcsOverride(acs);
    if (spOverride || acs) setAdvancedOpen(true);
    setAttrEmail(data.attrEmail ?? ""); setAttrName(data.attrName ?? "");
    setAttrGroups(data.attrGroups ?? ""); setEnabled(data.enabled); setTrustEmail(data.trustEmail === true);
    // Defaults derive from the page origin, which does not change.
  }, [data]);

  const showSamlSkeleton = useDelayedFlag(settled === null);
  // Show a delayed skeleton while the state is unknown: the user just expanded this section.
  if (settled === null) {
    return showSamlSkeleton
      ? <div className="border-t border-border pt-2" data-testid="admin-saml"><PanelRowsSkeleton rows={3} testid="admin-saml-skeleton" /></div>
      : null;
  }
  const state = settled.state;
  if (state.kind === "hidden") return null;
  if (state.kind === "locked") {
    return (
      // Rendered inside the SAML row, which draws the frame and the name.
      <div className="border-t border-border pt-2" data-testid="admin-saml">
        <UpgradeNotice kind={disclosureKindFromError(settled.error as ApiError)} isAdmin testId="saml-upgrade" lever="samlSso"
          title={t("adminAuth.samlLockedTitle")} body={t("adminAuth.samlLockedBody")} />
      </div>
    );
  }

  const spEntityId = spEntityOverride.trim() || defaults.spEntityId;
  const acsUrl = acsOverride.trim() || defaults.acsUrl;

  const onDownload = () => {
    void downloadSamlSpMetadata(token, { spEntityId, acsUrl }).then((ok) => { if (!ok) notify.error(t("adminSaml.downloadFailed")); });
  };

  const onImport = () => {
    if (!metadataSource.trim()) return;
    importMetadata.mutate(metadataImportBody(metadataSource), {
      onSuccess: (r) => {
        if (!r) return;
        setIdpEntityId(r.idpEntityId); setSsoUrl(r.ssoUrl); setIdpCert(r.idpCert);
        notify.success(t("adminSaml.imported"));
      },
      onError: (e) => notify.error(t(samlImportErrorKey(e instanceof ApiError ? e.code : undefined))),
    });
  };

  const onSave = () => {
    const body = {
      idpEntityId, ssoUrl, idpCert: idpCert.trim() ? idpCert : undefined,
      spEntityId, acsUrl,
      attrEmail: attrEmail.trim() || null, attrName: attrName.trim() || null, attrGroups: attrGroups.trim() || null,
      enabled,
      trustEmail,
    };
    // Saving with SAML off can remove a way in. The server asks first and the save repeats with
    // `confirm: true` once confirmed.
    const send = (confirm?: boolean) => update.mutate(confirm ? { ...body, confirm: true } : body, {
      onSuccess: () => { notify.success(t("toast.saved")); setIdpCert(""); },
      onError: (e) => {
        if (askFirst?.(e, () => send(true))) return;
        notify.error(t(samlSaveErrorKey(e instanceof ApiError ? e.code : undefined)));
      },
    });
    send();
  };

  return (
    <div className="border-t border-border pt-2" data-testid="admin-saml">
      <p className="mt-0 text-sm text-fg-dim">{t("adminAuth.samlBody")}</p>

      {/* Step 1: what the IdP needs from us, shown read-only with copy buttons. */}
      {/* Which IdP: its own steps, with its own field names, replace the generic two values. */}
      <label className="mt-3 flex flex-col gap-1 text-xs text-fg-dim">
        {t("signInPresets.samlGuidePick")}
        <Select size="sm" value={samlGuide?.id ?? ""} ariaLabel={t("signInPresets.samlGuidePick")} testId="saml-preset-select"
          options={[
            { value: "", label: t("signInPresets.samlGuideGeneric") },
            ...namedSamlPresets(),
          ]}
          onChange={(v) => setPresetId(v || null)} />
      </label>
      <div className={step}>{t("adminSaml.stepSp")}</div>
      <div className={PANEL} data-testid="saml-sp-metadata">
        {samlGuide ? (
          <PresetSteps preset={samlGuide} name={samlGuide.name} values={{ acsUrl, spEntityId }} />
        ) : (
          <>
            <p className="m-0 text-xs text-fg-dim">{t("adminSaml.stepSpHint")}</p>
            <ReadOnlyValue label={t("adminAuth.samlSpEntityId")} value={spEntityId} testId="saml-sp-entity" />
            <ReadOnlyValue label={t("adminAuth.samlAcsUrl")} value={acsUrl} testId="saml-acs-url" />
          </>
        )}
        <ReadOnlyValue label={t("adminSaml.metadataUrl")} value={defaults.metadataUrl} testId="saml-metadata-url" />
        <p className="mb-0 mt-1 text-xs text-fg-dim">{t("adminSaml.metadataUrlHint")}</p>
        <div className="mt-3">
          <Button size="sm" onClick={onDownload} data-testid="saml-sp-metadata-download"><ACTION_ICONS.download size={14} aria-hidden /> {t("adminSaml.downloadMetadata")}</Button>
        </div>

        <button
          type="button" className="mt-3 text-xs text-fg-dim underline-offset-2 hover:underline"
          aria-expanded={advancedOpen} aria-controls="saml-sp-advanced" data-testid="saml-sp-advanced-toggle"
          onClick={() => setAdvancedOpen((v) => !v)}
        >
          {t("adminSaml.advanced")}
        </button>
        {advancedOpen && (
          <div id="saml-sp-advanced" data-testid="saml-sp-advanced">
            <p className="mb-0 mt-1 text-xs text-fg-dim">{t("adminSaml.advancedHint")}</p>
            <label className={label}>{t("adminAuth.samlSpEntityId")}</label>
            <Input value={spEntityOverride} onChange={(e) => setSpEntityOverride(e.target.value)} placeholder={defaults.spEntityId} data-testid="saml-sp-entity-override" />
            <label className={label}>{t("adminAuth.samlAcsUrl")}</label>
            <Input value={acsOverride} onChange={(e) => setAcsOverride(e.target.value)} placeholder={defaults.acsUrl} data-testid="saml-acs-url-override" />
          </div>
        )}
      </div>

      {/* Step 2: what we need from the IdP. Importing its metadata fills all three values at once. */}
      <div className={step}>{t("adminSaml.stepIdp")}</div>
      <label className={label}>{t("adminSaml.importLabel")}</label>
      {samlGuide && <p className="m-0 mb-1 text-xs text-fg-dim" data-testid="saml-preset-metadata-hint">{t(samlGuide.metadataHint)}</p>}
      <div className="flex items-start gap-2">
        <textarea
          className="min-h-16 w-full rounded-md border border-border bg-transparent px-3 py-2 font-mono text-xs"
          value={metadataSource} onChange={(e) => setMetadataSource(e.target.value)}
          placeholder={samlGuide?.metadataPlaceholder ?? t("adminSaml.importPlaceholder")}
          data-testid="saml-metadata-source"
        />
        <Button size="sm" disabled={!metadataSource.trim() || importMetadata.isPending} onClick={onImport} data-testid="saml-metadata-import">
          <ACTION_ICONS.upload size={14} aria-hidden /> {t("adminSaml.import")}
        </Button>
      </div>

      <label className={label}>{t("adminAuth.samlIdpEntityId")}</label>
      <Input value={idpEntityId} onChange={(e) => setIdpEntityId(e.target.value)} placeholder="https://idp.example.com/metadata" data-testid="saml-idp-entity" />

      <label className={label}>{t("adminAuth.samlSsoUrl")}</label>
      <Input value={ssoUrl} onChange={(e) => setSsoUrl(e.target.value)} placeholder="https://idp.example.com/sso" data-testid="saml-sso-url" />

      <label className={label}>{t("adminAuth.samlCert")}</label>
      <textarea
        className="min-h-24 w-full rounded-md border border-border bg-transparent px-3 py-2 font-mono text-xs"
        value={idpCert} onChange={(e) => setIdpCert(e.target.value)}
        placeholder={data?.hasCert ? t("adminAuth.samlCertKeep") : "-----BEGIN CERTIFICATE-----"}
        data-testid="saml-cert"
      />

      <label className={label}>{t("adminAuth.samlAttrs")}</label>
      <div className="grid grid-cols-3 gap-2">
        <Input value={attrEmail} onChange={(e) => setAttrEmail(e.target.value)} placeholder={t("adminAuth.samlAttrEmail")} data-testid="saml-attr-email" />
        <Input value={attrName} onChange={(e) => setAttrName(e.target.value)} placeholder={t("adminAuth.samlAttrName")} data-testid="saml-attr-name" />
        <Input value={attrGroups} onChange={(e) => setAttrGroups(e.target.value)} placeholder={t("adminAuth.samlAttrGroups")} data-testid="saml-attr-groups" />
      </div>

      <label className="my-4 mb-1 flex items-center gap-2 text-sm">
        <Switch checked={enabled} onChange={setEnabled} testId="saml-enabled" />
        {t("adminAuth.samlEnabled")}
      </label>
      {/* SAML assertions carry no "verified" attribute, so invites are accepted only when the admin
          trusts the IdP's addresses. */}
      <label className="mb-1 flex items-start gap-2 text-sm">
        <Switch checked={trustEmail} onChange={setTrustEmail} testId="saml-trust-email" />
        <span>
          {t("adminAuth.samlTrustEmail")}
          <span className="block text-xs text-fg-dim">{t("adminAuth.samlTrustEmailHint")}</span>
        </span>
      </label>

      <div className="mt-5 flex gap-2">
        <Button variant="primary" size="sm" disabled={update.isPending} onClick={onSave} data-testid="saml-save">{t("common.save")}</Button>
      </div>
    </div>
  );
}
