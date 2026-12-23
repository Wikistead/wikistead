import { useRef, useState } from "react";
import { wrapExample, type AssistantText } from "@wikistead/extensions";
import { useTranslation } from "react-i18next";
import { Trash2, Upload } from "lucide-react";
import { ListRow, ListBox } from "../ui/list-rows";
import { LoadFailed } from "../ui/LoadFailed";
import { Button, IconButton } from "../ui/Button";
import { ConfirmDialog } from "../ui/dialogs";
import { Badge } from "../ui/Badge";
import { Switch } from "../ui/Switch";
import { PANEL_ACCENT } from "../ui/panel";
import { SettingsSection } from "../ui/SettingsSection";
import { notify } from "../ui/toast";
import { problemToast } from "../data/problem-message";
import {
  useAdminExtensions,
  useApproveExtensionUpdate,
  useInstallExtension,
  usePreviewExtension,
  useSetExtensionEnabled,
  useUninstallExtension,
} from "../data/queries";
import type { ExtensionGrant, ExtensionPreviewDTO } from "../data/extensions";
import { SettingsPane } from "./SettingsShell";

// Bundled extensions are switched on and off. Installed ones come from a signed package whose
// capabilities, network domains and AI-facing text the admin approves before it runs. An update asking
// for more waits while the old version keeps running.
const CAPABILITY_KEYS: Record<string, string> = {
  theme: "adminExtensions.cap.theme",
  "render-markdown": "adminExtensions.cap.renderMarkdown",
  "host-list": "adminExtensions.cap.hostList",
  "design-tokens": "adminExtensions.cap.designTokens",
  "kb.tree": "adminExtensions.cap.kbTree",
  "kb.content": "adminExtensions.cap.kbContent",
  "kb.links": "adminExtensions.cap.kbLinks",
  "kb.search": "adminExtensions.cap.kbSearch",
  "kb.people": "adminExtensions.cap.kbPeople",
};

function GrantList({ grant, testId }: { grant: ExtensionGrant; testId: string }) {
  const { t } = useTranslation();
  if (grant.capabilities.length === 0 && grant.domains.length === 0) {
    return <p className="m-0 text-xs text-fg-dim" data-testid={testId}>{t("adminExtensions.asksNothing")}</p>;
  }
  return (
    <ul className="m-0 list-disc pl-5 text-xs" data-testid={testId}>
      {grant.capabilities.map((c) => (
        // An unknown capability (a newer package on an older console) is named as itself, never hidden.
        <li key={`c:${c}`}>{CAPABILITY_KEYS[c] ? t(CAPABILITY_KEYS[c]) : c}</li>
      ))}
      {grant.domains.map((d) => <li key={`d:${d}`}>{t("adminExtensions.domain", { domain: d })}</li>)}
    </ul>
  );
}

/** What AI assistants will be told about an extension's macros: every word the author wrote, uncut. */
function AssistantTextList({ text, changed, testId }: { text: AssistantText | null; changed?: boolean; testId: string }) {
  const { t } = useTranslation();
  if (!text) return null;
  const line = "m-0 whitespace-pre-wrap break-words";
  return (
    <div className="mt-2 text-xs" data-testid={testId}>
      <p className="m-0 text-fg-dim">{t("adminExtensions.assistant.note")}</p>
      {changed && <p className="m-0 mt-1 font-medium" data-testid={`${testId}-changed`}>{t("adminExtensions.assistant.changed")}</p>}
      {/* The name is delivered with the text, and an update may change it. */}
      <p className="m-0 mt-2 break-words" data-testid={`${testId}-name`}>{text.name}</p>
      {text.macros.map((m) => (
        <dl key={m.names.join()} className="m-0 mt-2 grid grid-cols-1 gap-x-3 gap-y-1 border-t border-border pt-2 sm:grid-cols-[max-content_minmax(0,1fr)]">
          <dt className="col-span-full"><code className="break-all">{m.names.join(", ")}</code></dt>
          <dt className="text-fg-dim">{t("adminExtensions.assistant.summary")}</dt><dd className={line}>{m.summary}</dd>
          <dt className="text-fg-dim">{t("adminExtensions.assistant.whenToUse")}</dt><dd className={line}>{m.whenToUse}</dd>
          <dt className="text-fg-dim">{t("adminExtensions.assistant.bodyFormat")}</dt><dd className={line}>{m.bodyFormat}</dd>
          <dt className="text-fg-dim">{t("adminExtensions.assistant.example")}</dt>
          <dd className="m-0"><pre className={line}>{wrapExample(m.kind, m.names[0]!, m.example)}</pre></dd>
        </dl>
      ))}
    </div>
  );
}

const megabytes = (bytes: number) => `${Math.round(bytes / 100_000) / 10} MB`;

export function AdminExtensionsTab() {
  const { t } = useTranslation();
  const q = useAdminExtensions();
  const preview = usePreviewExtension();
  const install = useInstallExtension();
  const approve = useApproveExtensionUpdate();
  const setEnabled = useSetExtensionEnabled();
  const uninstall = useUninstallExtension();
  const fileRef = useRef<HTMLInputElement>(null);
  const [picked, setPicked] = useState<{ pkg: unknown; preview: ExtensionPreviewDTO } | null>(null);
  const [removing, setRemoving] = useState<{ id: string; name: string } | null>(null);

  const onPick = async (files: FileList | null) => {
    const file = files?.[0];
    if (fileRef.current) fileRef.current.value = "";
    if (!file) return;
    let pkg: unknown;
    try {
      pkg = JSON.parse(await file.text());
    } catch {
      notify.error(t("adminExtensions.badFile"));
      return;
    }
    preview.mutate(pkg, { onSuccess: (p) => { if (p) setPicked({ pkg, preview: p }); }, onError: problemToast(t) });
  };

  const data = q.data;
  return (
    <SettingsPane width="page" testId="admin-extensions" title={t("adminExtensions.title")} description={t("adminExtensions.body")}>
      {/* On a failed load, show the error and no lists. */}
      {q.isError && <LoadFailed testId="admin-extensions-failed" onRetry={() => { void q.refetch(); }} />}
      <SettingsSection heading={t("adminExtensions.bundledTitle")}>
        <ListBox data-testid="extension-bundled-list">
          {(data?.bundled ?? []).map((b) => (
            <ListRow key={b.id} data-testid="extension-bundled-item">
              <Switch
                checked={b.enabled}
                disabled={setEnabled.isPending}
                ariaLabel={t(b.enabled ? "adminExtensions.turnOff" : "adminExtensions.turnOn", { name: b.name })}
                testId="extension-toggle"
                onChange={(enabled) => setEnabled.mutate({ id: b.id, enabled }, { onError: problemToast(t) })}
              />
              <span className="min-w-0 flex-1">
                <span className="block text-sm">{b.name}</span>
                <span className="block text-xs text-fg-dim">{b.description}</span>
              </span>
            </ListRow>
          ))}
        </ListBox>
      </SettingsSection>

      <SettingsSection heading={t("adminExtensions.installedTitle")}>
        {data && !data.frameOriginConfigured && (
          <p className="m-0 mb-2 text-xs text-fg-dim" data-testid="extension-no-frame-origin">{t("adminExtensions.notConfigured")}</p>
        )}
        {data && data.limits.maxInstalled !== null && (
          <p className="m-0 mb-2 text-xs text-fg-dim" data-testid="extension-limit">
            {t("adminExtensions.limit", { used: data.limits.installedCount, max: data.limits.maxInstalled })}
          </p>
        )}
        {/* No inner scroll here: a waiting update's text has to be readable whole next to its approve button. */}
        <ListBox data-testid="extension-installed-list" style={{ maxHeight: "none" }}>
          {data && data.installed.length === 0 && <p className="text-xs text-fg-dim">{t("adminExtensions.empty")}</p>}
          {data && data.installed.map((x) => (
              <ListRow key={x.id} data-testid="extension-installed-item">
                <Switch
                  checked={x.enabled}
                  disabled={setEnabled.isPending}
                  ariaLabel={t(x.enabled ? "adminExtensions.turnOff" : "adminExtensions.turnOn", { name: x.name })}
                  testId="extension-installed-toggle"
                  onChange={(enabled) => setEnabled.mutate({ id: x.id, enabled }, { onError: problemToast(t) })}
                />
                <span className="min-w-0 flex-1">
                  <span className="block text-sm">
                    {x.name} <span className="text-xs text-fg-dim">{t("adminExtensions.version", { version: x.version })}</span>
                  </span>
                  {x.revoked && <Badge tone="danger" data-testid="extension-revoked">{t("adminExtensions.revoked")}</Badge>}
                  <GrantList grant={{ capabilities: x.grantedCapabilities, domains: x.grantedDomains }} testId="extension-grant" />
                  {x.assistantText && (
                    <details className="mt-1 text-xs" data-testid="extension-assistant-details">
                      <summary className="cursor-pointer">{t("adminExtensions.assistant.title")}</summary>
                      <AssistantTextList text={x.assistantText} testId="extension-assistant-text" />
                    </details>
                  )}
                  {x.pending && (
                    <span className={`mt-2 block ${PANEL_ACCENT}`} data-testid="extension-pending">
                      {x.pending.addedCapabilities.length + x.pending.addedDomains.length > 0 ? (
                        <>
                          <span className="block text-xs">{t("adminExtensions.updateWaiting", { version: x.pending.version })}</span>
                          <GrantList grant={{ capabilities: x.pending.addedCapabilities, domains: x.pending.addedDomains }} testId="extension-pending-grant" />
                        </>
                      ) : (
                        <span className="block text-xs" data-testid="extension-pending-text-only">{t("adminExtensions.updateWaitingText", { version: x.pending.version })}</span>
                      )}
                      {x.pending.assistantText && <span className="mt-2 block text-xs">{t("adminExtensions.assistant.title")}</span>}
                      <AssistantTextList text={x.pending.assistantText} changed={x.pending.assistantTextChanged} testId="extension-pending-assistant-text" />
                      <Button size="sm" variant="primary" className="mt-2" data-testid="extension-approve-update" disabled={approve.isPending}
                        onClick={() => approve.mutate({ id: x.id, approve: x.pending!.requested }, {
                          onSuccess: () => notify.success(t("toast.saved")), onError: problemToast(t),
                        })}>
                        {t("adminExtensions.approveUpdate")}
                      </Button>
                    </span>
                  )}
                </span>
                {/* Red at rest, plus a confirm naming the extension. */}
                <IconButton aria-label={t("adminExtensions.uninstall")} data-testid="extension-uninstall" variant="danger"
                  onClick={() => setRemoving({ id: x.id, name: x.name })}>
                  <Trash2 size={14} />
                </IconButton>
              </ListRow>
            ))}
        </ListBox>
      </SettingsSection>

      <SettingsSection heading={t("adminExtensions.uploadTitle")}>
        {/* Only once loaded: a failed load must not read as "no signers". */}
        {data && !data.signersConfigured && (
          <p className="m-0 text-xs text-fg-dim" data-testid="extension-no-signers">{t("adminExtensions.noSigners")}</p>
        )}
        {data && data.signersConfigured && (
          <>
            <p className="m-0 mb-2 text-xs text-fg-dim">{t("adminExtensions.uploadHint", { size: megabytes(data.limits.maxPackageBytes) })}</p>
            <input ref={fileRef} type="file" accept=".json,application/json" hidden data-testid="extension-file" onChange={(e) => { void onPick(e.target.files); }} />
            <Button disabled={preview.isPending} onClick={() => fileRef.current?.click()} data-testid="extension-pick">
              <Upload size={14} aria-hidden /> {t("adminExtensions.uploadLabel")}
            </Button>
          </>
        )}
        {picked && (
          <div className={`mt-3 ${PANEL_ACCENT}`} data-testid="extension-preview">
            <p className="m-0 text-sm">
              {picked.preview.manifest.name} <span className="text-xs text-fg-dim">{t("adminExtensions.version", { version: picked.preview.manifest.version })}</span>
            </p>
            <p className="m-0 text-xs text-fg-dim">{picked.preview.manifest.description}</p>
            <p className="m-0 mt-2 text-xs">{t("adminExtensions.asks")}</p>
            <GrantList grant={picked.preview.requested} testId="extension-preview-grant" />
            {picked.preview.assistantText && <p className="m-0 mt-3 text-xs">{t("adminExtensions.assistant.title")}</p>}
            <AssistantTextList text={picked.preview.assistantText} changed={picked.preview.assistantTextChanged} testId="extension-preview-assistant-text" />
            <div className="mt-3 flex gap-2">
              <Button variant="primary" data-testid="extension-install" disabled={install.isPending || picked.preview.nameClash.length > 0}
                onClick={() => install.mutate(
                  { pkg: picked.pkg, approve: picked.preview.requested, update: picked.preview.installedVersion ? picked.preview.manifest.id : null },
                  { onSuccess: () => { setPicked(null); notify.success(t("toast.saved")); }, onError: problemToast(t) },
                )}>
                {t("adminExtensions.install")}
              </Button>
              <Button variant="ghost" data-testid="extension-install-cancel" onClick={() => setPicked(null)}>{t("adminExtensions.cancel")}</Button>
            </div>
          </div>
        )}
      </SettingsSection>

      <ConfirmDialog
        open={removing !== null}
        title={t("adminExtensions.uninstallTitle")}
        message={removing ? t("adminExtensions.uninstallConfirm", { name: removing.name }) : ""}
        confirmLabel={t("adminExtensions.uninstall")}
        confirmTestId="extension-uninstall-confirm"
        onClose={() => setRemoving(null)}
        onConfirm={() => {
          if (removing) uninstall.mutate(removing.id, { onSuccess: () => notify.success(t("toast.saved")), onError: problemToast(t) });
          setRemoving(null);
        }}
      />
    </SettingsPane>
  );
}
