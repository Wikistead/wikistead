import { useState } from "react";
import { ListRow, ListBox } from "../ui/list-rows";
import { useTranslation } from "react-i18next";
import { LoadFailed } from "../ui/LoadFailed";
import { Trash2 } from "lucide-react";
import { useEmbedProviders, useUpdateEmbedProviders } from "../data/queries";
import { Button, IconButton } from "../ui/Button";
import { Input } from "../ui/Input";
import { notify } from "../ui/toast";
import { SettingsSection } from "../ui/SettingsSection";
import { SettingsField } from "../ui/SettingsField";
import { SettingsSaveBar, useDirtyForm } from "../ui/SettingsSaveBar";
import { ACTION_ICONS } from "../components/ui/action-icons";

// Mirrors the server's normalizeEmbedProviders, so the UI shows what will be stored.
function normalizeHost(input: string): string {
  let h = input.trim().toLowerCase();
  h = h.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/[/?#].*$/, "").replace(/:\d+$/, "").replace(/^\.+/, "").replace(/\.+$/, "");
  return /^[a-z0-9.-]+$/.test(h) && h.includes(".") ? h : "";
}

const NO_HOSTS: string[] = [];

// External-embed host allowlist, off by default. The app's own origin is rejected because same-origin
// embeds would escape the sandbox.
export function AdminEmbedsSection() {
  const { t } = useTranslation();
  const providers = useEmbedProviders();
  const update = useUpdateEmbedProviders();
  const [draft, setDraft] = useState("");

  const form = useDirtyForm<string[]>({
    initial: providers.data?.providers ?? NO_HOSTS,
    onSave: async (hosts) => {
      try {
        await update.mutateAsync(hosts);
        notify.success(t("toast.saved"));
      } catch (e) {
        notify.error(t("toast.actionFailed"));
        throw e;
      }
    },
  });
  const hosts = form.values;

  const ownOrigin = typeof window !== "undefined" ? window.location.hostname.toLowerCase() : "";
  const add = () => {
    const h = normalizeHost(draft);
    if (!h) { notify.error(t("adminEmbeds.invalidHost")); return; }
    if (h === ownOrigin) { notify.error(t("adminEmbeds.ownOrigin")); return; }
    if (hosts.includes(h)) { setDraft(""); return; }
    form.setValues([...hosts, h]);
    setDraft("");
  };
  const remove = (h: string) => form.setValues(hosts.filter((x) => x !== h));

  return (
    <SettingsSection heading={t("adminEmbeds.title")} description={t("adminEmbeds.body")} testId="admin-embeds">
      <SettingsField label={t("adminEmbeds.host")}>
        {(field) => (
          <div className="flex items-center gap-2">
            <Input
              {...field}
              inputSize="sm"
              className="min-w-0 flex-1"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }}
              placeholder="youtube.com"
              disabled={providers.isError}
              data-testid="embed-host-input"
            />
            <Button variant="default" size="sm" disabled={!draft.trim() || providers.isError} onClick={add} data-testid="embed-host-add"><ACTION_ICONS.add size={14} aria-hidden /> {t("adminEmbeds.add")}</Button>
          </div>
        )}
      </SettingsField>

      <ListBox className="mt-4" data-testid="embed-host-list">
        {hosts.map((h) => (
          <ListRow key={h} data-testid="embed-host-item">
            <span className="min-w-0 flex-1 text-sm [overflow-wrap:anywhere]">{h}</span>
            {/* No confirm: removal is staged and can be cancelled on the save bar. */}
            <IconButton aria-label={t("adminEmbeds.remove")} data-testid="embed-host-remove" variant="danger" onClick={() => remove(h)}>
              <Trash2 size={14} />
            </IconButton>
          </ListRow>
        ))}
        {/* A load failure is shown as such, never as an empty list. */}
        {providers.isError && <LoadFailed testId="admin-embeds-failed" onRetry={() => { void providers.refetch(); }} />}
        {!providers.isError && !providers.isLoading && hosts.length === 0 && <p className="m-0 py-2 text-sm text-fg-dim">{t("adminEmbeds.empty")}</p>}
      </ListBox>

      <SettingsSaveBar form={form} testId="embed-save" />
    </SettingsSection>
  );
}
