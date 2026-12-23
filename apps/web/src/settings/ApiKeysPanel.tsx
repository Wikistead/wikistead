import { useEffect, useState } from "react";
import { ListRow, ListBox } from "../ui/list-rows";
import { SpaceIcon } from "../ui/SpaceIcon";
import type { TFunction } from "i18next";
import { expiryChoices, defaultExpiry } from "./key-expiry-choices";
import { RESOURCE_TYPE_OPTIONS, derivedScope, newKeyDefaultExpiry, type Matrix } from "./api-key-permissions";
import { useTranslation } from "react-i18next";
import { Copy, Trash2, ChevronRight } from "lucide-react";
import { useCreateApiKey, useCreateNarrowedApiKey, useRevokeApiKey, useAdminRevokeApiKey, useSpacesPage, useSpaceNameSearch, type ApiScope, type ApiKeySummary, type ApiKeyCreated } from "../data/queries";
import { Button, IconButton } from "../ui/Button";
import { FormRow } from "../ui/FormRow";
import { filterSpaceOptions, type SpaceOption } from "./space-filter";
import { ConfirmDialog } from "../ui/dialogs";
import { Input } from "../ui/Input";
import { Select } from "../ui/Select";
import { notify } from "../ui/toast";
import { OneTimeSecret } from "../ui/OneTimeSecret";
import { relTime } from "../ui/relative-time";
import { Badge } from "../ui/Badge";
import { LoadFailed } from "../ui/LoadFailed";
import { PANEL } from "../ui/panel";
import { Checkbox } from "../components/ui/checkbox";
import { SettingsField } from "../ui/SettingsField";
import { SettingsSection } from "../ui/SettingsSection";
import { UnsavedLeaveGuard } from "./UnsavedLeaveGuard";
import { problemToast } from "../data/problem-message";
import { ACTION_ICONS } from "../components/ui/action-icons";

// When the key last authenticated: relative, with the exact time on hover. "Never used" is shown explicitly.
function LastUsed({ at }: { at: string | null }) {
  const { t, i18n } = useTranslation();
  if (!at) {
    return <span className="flex-none text-xs text-fg-dim" data-testid="api-key-last-used" data-used="never">{t("adminApi.neverUsed")}</span>;
  }
  const { rel, abs } = relTime(at, i18n.language);
  return (
    <time className="flex-none text-xs text-fg-dim" dateTime={at} data-tip={`${t("adminApi.lastUsed")}: ${abs}`} data-testid="api-key-last-used" data-used="yes">
      {t("adminApi.lastUsedRel", { rel })}
    </time>
  );
}

/**
 * The short mark on a confined key's row. confinementTip is the long form.
 *
 * The label counts every space the key reaches, while the tooltip only names the spaces the user can view.
 */
function confinementLabel(k: ApiKeySummary, t: TFunction): string {
  const parts: string[] = [];
  if (k.spaces) parts.push(t("adminApi.confinedSpaces", { count: k.spaces.count }));
  if (k.capabilities) parts.push(t("adminApi.confinedCaps", { count: k.capabilities.length }));
  // v2 keys use resource types instead of capabilities. The server refuses keys with both.
  if (k.permissions) parts.push(t("adminApi.confinedTypes", { count: Object.keys(k.permissions).length }));
  return parts.join(" · ");
}

function confinementTip(k: ApiKeySummary, t: TFunction): string {
  const lines: string[] = [];
  if (k.spaces) {
    const named = k.spaces.named.map((s) => s.name);
    const hidden = k.spaces.count - named.length;
    lines.push([...named, hidden > 0 ? t("adminApi.confinedHidden", { count: hidden }) : null].filter(Boolean).join(", "));
  }
  // v1 capabilities use the shared `adminRoles.cap.*` labels.
  if (k.capabilities) lines.push(k.capabilities.map((c) => t(`adminRoles.cap.${c}`)).join(", "));
  if (k.permissions) {
    lines.push(Object.entries(k.permissions)
      .map(([type, action]) => `${t(`adminApi.type.${type}`)}: ${t(`adminApi.scope_${action}`)}`).join(", "));
  }
  return lines.join(" · ");
}

// Key list and create form, shared by the admin console (all keys) and a member's own settings.
// `canIssue` hides the form when issuing is restricted to admins. The server enforces it regardless.
export function ApiKeysPanel({
  keys, canIssue, maxScope, maxAgeDays, emptyText, admin = false,
}: {
  keys: ApiKeySummary[];
  canIssue: boolean;
  maxScope: ApiScope;
  // Maximum key lifetime set by the tenant, or null for none.
  maxAgeDays?: number | null;
  emptyText?: string;
  // Admin view: shows each key's owner and revokes through the admin route.
  admin?: boolean;
}) {
  const { t } = useTranslation();
  const create = useCreateApiKey();
  const revokeOwn = useRevokeApiKey();
  const revokeAdmin = useAdminRevokeApiKey();
  const revoke = admin ? revokeAdmin : revokeOwn;
  const [name, setName] = useState("");
  const [scope, setScope] = useState<ApiScope>("read");
  // "" means no expiry. The value must be one of the options or the Select renders a bare chevron, so not
  // `defaultExpiry`, which returns "never" without a ceiling.
  const [expiry, setExpiry] = useState<string>(() => newKeyDefaultExpiry(expiryChoices(maxAgeDays)));
  const [created, setCreated] = useState<ApiKeyCreated | null>(null);
  // Narrowing is collapsed by default. Keys narrow to spaces only.
  const narrowedCreate = useCreateNarrowedApiKey();
  const spacesQ = useSpacesPage();
  const [spaceFilter, setSpaceFilter] = useState("");
  const [narrowing, setNarrowing] = useState(false);
  // Picked spaces keep their names: a filtered result page may not include them.
  const [pickedSpaces, setPickedSpaces] = useState<SpaceOption[]>([]);
  const pickedIds = pickedSpaces.map((s) => s.id);
  // Filtering searches on the server. Otherwise the list is the first page only, so "more" is a flag.
  const spaceSearch = useSpaceNameSearch(spaceFilter);
  const allSpaces = spacesQ.data?.spaces ?? [];
  const filtering = spaceFilter.trim().length > 0;
  const sourceSpaces = filtering ? (spaceSearch.data?.spaces ?? []) : allSpaces;
  const shownSpaces = filterSpaceOptions(sourceSpaces, spaceFilter, pickedSpaces);
  const moreMatches = filtering
    ? (spaceSearch.data?.hasMore ?? false)
    : (spacesQ.data?.hasMore ?? false);
  // A failed fetch must not look like "no spaces", or a key could be issued unconfined by mistake.
  const spacesFailed = filtering ? spaceSearch.isError : spacesQ.isError;
  // Resource type -> read/write, from which scope is derived. v1 keys keep their capability verbs, since any
  // mapping to types would widen them.
  const [matrix, setMatrix] = useState<Matrix>({});
  const matrixPicked = Object.keys(matrix).length > 0;
  // Revocation is permanent, so it is confirmed by name.
  const [revoking, setRevoking] = useState<{ id: string; name: string } | null>(null);

  // Under a read cap, write isn't offerable.
  const scopeOptions = (maxScope === "read" ? (["read"] as ApiScope[]) : (["read", "write"] as ApiScope[]))
    .map((s) => ({ value: s, label: t(`adminApi.scope_${s}`) }));
  // With a matrix the scope is derived. Otherwise the Select decides.
  const effScope: ApiScope = maxScope === "read" ? "read"
    : matrixPicked ? derivedScope(matrix) : scope;
  // Choices derive from the ceiling, so a short ceiling (e.g. 3 days) still has options.
  const expiryOptions = expiryChoices(maxAgeDays).map((c) => ({
    value: c.value,
    label: c.days === null ? t("adminApi.expiryNever") : t("adminApi.expiryDays", { count: c.days }),
  }));
  // The ceiling loads asynchronously, so reset the selection if it is no longer an option.
  useEffect(() => {
    if (!expiryOptions.some((o) => o.value === expiry)) setExpiry(newKeyDefaultExpiry(expiryChoices(maxAgeDays)));
  }, [maxAgeDays]);
  // One default lifetime whatever types are selected, so no key defaults to never expiring. Not a cap.
  const [expiryTouched, setExpiryTouched] = useState(false);
  useEffect(() => {
    if (expiryTouched) return;
    setExpiry(newKeyDefaultExpiry(expiryChoices(maxAgeDays)));
  }, [maxAgeDays, expiryTouched]);

  const onCreate = () => {
    if (!name.trim()) return;
    const done = (k: ApiKeyCreated | null) => {
      if (!k) return;
      setCreated(k); setName(""); setExpiry(newKeyDefaultExpiry(expiryChoices(maxAgeDays)));
      setPickedSpaces([]); setMatrix({}); setNarrowing(false); setExpiryTouched(false);
      notify.success(t("toast.saved"));
    };
    const base = { name: name.trim(), scope: effScope, expiresInDays: expiry === "" ? null : Number(expiry) };
    // Picked spaces or permissions send the key to the narrowing endpoint; otherwise it is a
    // plain key.
    if (narrowing && (pickedSpaces.length > 0 || matrixPicked)) {
      narrowedCreate.mutate({
        ...base,
        ...(pickedIds.length > 0 ? { spaces: pickedIds } : {}),
        // Never the v1 verbs: the server refuses keys with both (`mixed_permission_model`).
        ...(matrixPicked ? { permissions: matrix } : {}),
      }, { onSuccess: done, onError: problemToast(t) });
      return;
    }
    create.mutate(base, { onSuccess: done, onError: problemToast(t) });
  };
  const toggle = (list: string[], set: (v: string[]) => void, id: string) =>
    set(list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);

  return (
    <>
      {canIssue && (
        <SettingsSection heading={t("adminApi.createTitle")}>
          <FormRow>
            <SettingsField className="min-w-0 flex-1" label={t("adminApi.name")}>
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={t("adminApi.namePlaceholder")} data-testid="api-key-name" />
            </SettingsField>
            {/* Hidden while a matrix is picked, since the scope is then derived. */}
            {!matrixPicked && (
              <Select value={effScope} onChange={(v) => setScope(v as ApiScope)} ariaLabel={t("adminApi.scope")} testId="api-key-scope" options={scopeOptions} />
            )}
            <Select value={expiry} onChange={(v) => { setExpiryTouched(true); setExpiry(v); }} ariaLabel={t("adminApi.expiry")} testId="api-key-expiry" options={expiryOptions} />
            <Button variant="primary" disabled={!name.trim() || create.isPending || narrowedCreate.isPending} onClick={onCreate} data-testid="api-key-create"><ACTION_ICONS.add size={14} aria-hidden /> {t("adminApi.create")}</Button>
          </FormRow>
          {/* Create button instead of a save bar. Leaving with a typed but unissued name still asks first. */}
          <UnsavedLeaveGuard when={name.trim() !== ""} testId="api-key" />
          {/* Same label in both states. The rotated chevron shows whether it is open. */}
          <Button variant="ghost" size="sm" className="mt-1" data-testid="api-key-narrow-toggle"
            aria-expanded={narrowing} aria-controls="api-key-narrow-panel"
            onClick={() => setNarrowing((v) => !v)}>
            <ChevronRight size={14} aria-hidden
              className={`transition-transform duration-150 ${narrowing ? "rotate-90" : ""}`} />
            {t("adminApi.narrowShow")}
          </Button>
          {narrowing && (
            <div id="api-key-narrow-panel" className={`mt-2 flex flex-col gap-2 ${PANEL}`} data-testid="api-key-narrow">
              <p className="text-xs text-fg-dim">{t("adminApi.narrowHint")}</p>
              <div className="flex flex-col gap-1">
                <span className="text-xs text-fg-dim">{t("adminApi.narrowSpaces")}</span>
                {/* Checkboxes, because this is a multi-select (unlike the member typeahead). */}
                <Input value={spaceFilter} onChange={(e) => setSpaceFilter(e.target.value)}
                  placeholder={t("adminApi.spaceFilter")} aria-label={t("adminApi.spaceFilter")}
                  data-testid="api-key-space-filter" />
                {spacesFailed ? (
                  <LoadFailed
                    testId="api-key-space-list-failed"
                    onRetry={() => { void (filtering ? spaceSearch.refetch() : spacesQ.refetch()); }}
                  />
                ) : (
                  <>
                    <ListBox className="flex flex-col gap-1" data-testid="api-key-space-list">
                      {shownSpaces.map((sp) => (
                        <label key={sp.id} className="flex items-center gap-2 text-sm" data-testid="api-key-space-option">
                          <Checkbox checked={pickedIds.includes(sp.id)}
                            onCheckedChange={() => setPickedSpaces((prev) => prev.some((p) => p.id === sp.id)
                              ? prev.filter((p) => p.id !== sp.id)
                              : [...prev, { id: sp.id, name: sp.name, iconImageUrl: sp.iconImageUrl }])}
                            data-testid={`api-key-space-${sp.id}`} />
                          <SpaceIcon id={sp.id} name={sp.name} image={sp.iconImageUrl} size={18} />
                          <span className="min-w-0 truncate">{sp.name}</span>
                        </label>
                      ))}
                    </ListBox>
                    {/* Shown when the list is incomplete, so it is not mistaken for every space. */}
                    {moreMatches && (
                      <span className="text-xs text-fg-dim" data-testid="api-key-space-more">
                        {t("adminApi.spaceFilterMore")}
                      </span>
                    )}
                  </>
                )}
              </div>
              <div className="flex flex-col gap-1">
                <span className="text-xs text-fg-dim">{t("adminApi.narrowCaps")}</span>
                {/* Resource type x none/read/write, so `write` cannot be picked with the type unticked. */}
                {/* One grid so columns align. Rows use `contents` to keep their testid. */}
                <div
                  className="grid grid-cols-[minmax(0,1fr)_max-content_max-content_max-content] items-center gap-x-3 gap-y-1 text-sm"
                  data-testid="api-key-perm-list"
                >
                  {RESOURCE_TYPE_OPTIONS.map((o) => (
                    <div key={o.id} className="contents" data-testid="api-key-perm-row">
                      <span className="min-w-0 truncate">{t(`adminApi.type.${o.id}`)}</span>
                      {(["none", "read", "write"] as const).map((a) => {
                        // Types without a write route get an empty cell, keeping the columns aligned.
                        if (a === "write" && !o.writable) return <span key={a} aria-hidden="true" />;
                        const on = a === "none" ? matrix[o.id] === undefined : matrix[o.id] === a;
                        return (
                          <label key={a} className="flex flex-none items-center gap-1 text-xs text-fg-dim">
                            <input type="radio" name={`api-key-perm-${o.id}`} checked={on}
                              onChange={() => setMatrix((m) => {
                                const next = { ...m };
                                if (a === "none") delete next[o.id]; else next[o.id] = a;
                                return next;
                              })}
                              data-testid={`api-key-perm-${o.id}-${a}`} />
                            <span>{t(`adminApi.action_${a}`)}</span>
                          </label>
                        );
                      })}
                    </div>
                  ))}
                </div>
                {/* Replaces the hidden scope Select: one write cell makes it a write key. */}
                {matrixPicked && (
                  <span className="text-xs text-fg-dim" data-testid="api-key-derived-scope">
                    {t("adminApi.derivedScope", { scope: t(`adminApi.scope_${derivedScope(matrix)}`) })}
                  </span>
                )}
              </div>
            </div>
          )}
        </SettingsSection>
      )}

      <SettingsSection heading={t("adminApi.listTitle")}>
        {/* The plaintext is shown only once. */}
        {created && <OneTimeSecret value={created.plaintext} testId="api-key-plaintext" />}

        <ListBox data-testid="api-key-list">
          {keys.map((k) => (
            <ListRow key={k.id} data-testid="api-key-item">
              <Badge uppercase tone={k.scope === "write" ? "accent" : "neutral"} className="min-w-12" data-scope={k.scope}>{t(`adminApi.scope_${k.scope}`)}</Badge>
              <span className="min-w-0 flex-1 text-sm [overflow-wrap:anywhere]">{k.name}</span>
              {admin && <span className="flex-none max-w-[9rem] truncate text-xs text-fg-dim" data-testid="api-key-owner" data-tip={k.ownerName ?? k.ownerUserId}>{k.ownerName ?? k.ownerUserId}</span>}
              {/* One badge with details in the tooltip, keeping rows one line. Unconfined keys get none. */}
              {(k.spaces || k.capabilities || k.permissions) && (
                <Badge
                  data-testid="api-key-confinement"
                  data-tip={confinementTip(k, t)}
                >{confinementLabel(k, t)}</Badge>
              )}
              {/* v1 keys are never converted automatically. The badge lets admins find and reissue them. */}
              {k.permissionModel === 1 && (k.capabilities || k.spaces) && (
                <Badge data-testid="api-key-legacy-model" data-tip={t("adminApi.legacyModelTip")}>
                  {t("adminApi.legacyModel")}
                </Badge>
              )}
              <code className="flex-none font-mono text-xs text-fg-dim">{k.keyPrefix}…</code>
              <LastUsed at={k.lastUsedAt} />
              <IconButton aria-label={t("adminApi.revoke")} data-testid="api-key-revoke" variant="danger"
                onClick={() => setRevoking({ id: k.id, name: k.name })}>
                <Trash2 size={14} />
              </IconButton>
            </ListRow>
          ))}
          {keys.length === 0 && <p className="text-xs text-fg-dim">{emptyText ?? t("adminApi.empty")}</p>}
        </ListBox>
      </SettingsSection>
      <ConfirmDialog
        open={revoking !== null}
        title={t("adminApi.revokeTitle")}
        message={revoking ? t("adminApi.revokeConfirm", { name: revoking.name }) : ""}
        confirmTestId="api-key-revoke-confirm"
        confirmLabel={t("common.revokeAction")}
        onClose={() => setRevoking(null)}
        onConfirm={() => {
          if (revoking) revoke.mutate(revoking.id, { onSuccess: () => notify.success(t("toast.apiKeyRevoked")), onError: problemToast(t) });
          setRevoking(null);
        }}
      />
    </>
  );
}
