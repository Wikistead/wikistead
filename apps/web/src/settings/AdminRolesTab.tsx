import { PANEL } from "../ui/panel";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  useRoles, useCreateRole, useUpdateRole, useDeleteRole,
  useTenantRoleDefaults, useSetTenantRoleDefaults, useEntitlements,
} from "../data/queries";
import { Link } from "react-router-dom";
import { UpgradeNotice } from "../ui/UpgradeNotice";
import { canCannotSentence, closureOf, nounCapability, roleDisplayName, tenantTierCaps, TENANT_TIER_CAPS } from "./role-nouns";
import { RoleTip, RoleCaps } from "../ui/RoleTip";
import { useSession } from "../session/SessionProvider";
import { Button, IconButton } from "../ui/Button";
import { ConfirmDialog } from "../ui/dialogs";
import { Input } from "../ui/Input";
import { RadioGroup } from "../ui/RadioGroup";
import { Select } from "../ui/Select";
import { notify } from "../ui/toast";
import { LoadFailed } from "../ui/LoadFailed";
import { Copy, Pencil, SlidersHorizontal, Trash2 } from "lucide-react";
import { SectionHeader } from "../ui/SectionHeader";
import { SettingsPane } from "./SettingsShell";
import { ScrollBox } from "../ui/ScrollBox";

// Custom role manager. A role is a named bundle of capabilities. The server expands assignments to
// FGA tuples and enforces tenant-admin plus the customRoles entitlement on every write.
// `manageAccess` exists only in custom roles, so it must be listed here to be grantable at all.
const CAPABILITIES = ["view", "comment", "edit", "publish", "delete", "share", "settings", "moderate", "manageAccess"] as const;
// Tenant-scope capabilities (mutually exclusive with the above). `manageConnections` lets a role run
// sign-in methods without full admin.
const TENANT_CAPABILITIES = ["createSpaces", "issueApiKeys", "manageConnections", "manageRoles", "viewAudit", "manageBilling"] as const;
// Capabilities that spend money get a visible marker in the picker.
const STRONG_CAPS: ReadonlySet<string> = new Set(["manageBilling", "manageConnections"]);

// `scope` is optional: inside a scope section it would repeat the heading. Lists that mix scopes pass it.
function RoleBadges({ scope, builtIn = false }: { scope?: "resource" | "tenant"; builtIn?: boolean }) {
  const { t } = useTranslation();
  return (
    <>
      {scope && (
        <span className="rounded bg-panel-2 px-1 text-[length:var(--text-xs)] uppercase tracking-wide text-fg-dim" data-testid="role-scope-badge">
          {t(scope === "tenant" ? "adminRoles.scopeTenant" : "adminRoles.scopeResource")}
        </span>
      )}
      {builtIn && <span className="rounded border border-border px-1 text-[length:var(--text-xs)] uppercase tracking-wide text-fg-dim" data-testid="role-builtin-badge">{t("adminRoles.builtIn")}</span>}
    </>
  );
}

// `lockLast` disables the sole checked box, matching the server's non-empty check. Implied capabilities
// are drawn checked and disabled, but only the picked set is saved, since subsumption can change.
type CapGroup = "read" | "write" | "admin" | "create";
const CAP_GROUP: Record<string, CapGroup> = {
  view: "read", comment: "read",
  edit: "write", publish: "write",
  delete: "admin", share: "admin", settings: "admin", moderate: "admin", manageAccess: "admin",
  createSpaces: "create", issueApiKeys: "create",
  manageConnections: "admin", manageRoles: "admin", viewAudit: "admin", manageBilling: "admin",
};

function CapabilityPicker({ value, onChange, idPrefix, list, disabled = false, lockLast = false }: { value: string[]; onChange?: (caps: string[]) => void; idPrefix: string; list: readonly string[]; disabled?: boolean; lockLast?: boolean }) {
  const { t } = useTranslation();
  const lastLocked = lockLast && value.length === 1;
  const implied = new Map<string, string>();
  for (const held of value) {
    // Shared closure, so the grid and the tooltips agree.
    for (const c of closureOf([held])) {
      if (c !== held && !value.includes(c)) implied.set(c, held);
    }
  }
  const renderItem = (c: string) => {
        const itemLocked = lastLocked && value.includes(c);
        const impliedBy = implied.get(c);
        const itemDisabled = disabled || itemLocked || impliedBy !== undefined;
        return (
          <label key={c} className={`flex items-start gap-1.5 text-sm${disabled || impliedBy ? " text-fg-dim" : ""}`}
            data-testid={impliedBy ? `${idPrefix}-implied-${c}` : undefined}
            data-tip={itemLocked ? t("adminRoles.lastCap") : impliedBy ? t("adminRoles.impliedBy", { cap: t(`adminRoles.cap.${impliedBy}`) }) : undefined}>
            <input
              type="checkbox"
              className="mt-1"
              data-testid={`${idPrefix}-cap-${c}`}
              checked={value.includes(c) || impliedBy !== undefined}
              disabled={itemDisabled}
              onChange={itemDisabled ? undefined : (e) => onChange?.(e.target.checked ? [...value, c] : value.filter((x) => x !== c))}
              readOnly={itemDisabled}
            />
            <span className="flex flex-col">
              <span>
                {t(`adminRoles.cap.${c}`)}
                {/* Verbs that spend money, or decide who can sign in, get a visible marker next to the name. */}
                {STRONG_CAPS.has(c) && (
                  <span className="ml-1.5 rounded border border-border px-1 text-xs text-fg-dim" data-testid={`${idPrefix}-strong-${c}`}>{t("adminRoles.strongCap")}</span>
                )}
                {impliedBy && <span className="ml-1.5 text-xs text-fg-dim">{t("adminRoles.impliedBy", { cap: t(`adminRoles.cap.${impliedBy}`) })}</span>}
              </span>
              {/* A plain-words description of what the capability allows. */}
              <span className="text-xs text-fg-dim" data-testid={`${idPrefix}-cap-desc-${c}`}>{t(`adminRoles.capDesc.${c}`)}</span>
            </span>
          </label>
        );
  };
  // The admin group is marked: it matches what the grant ceiling holds back from managers
  // (ADMIN_CLASS_ROLE_CAPS on the server).
  const groups: { key: CapGroup; caps: string[] }[] = [];
  for (const c of list) {
    const key = CAP_GROUP[c] ?? "admin";
    const g = groups.find((x) => x.key === key);
    if (g) g.caps.push(c); else groups.push({ key, caps: [c] });
  }
  if (groups.length < 2) {
    return <div className="flex flex-col gap-1.5">{list.map(renderItem)}</div>;
  }
  return (
    <div className="flex flex-col gap-3" data-testid={`${idPrefix}-cap-groups`}>
      {groups.map((g) => (
        <fieldset key={g.key} className="m-0 flex flex-col gap-1.5 border-0 p-0" data-testid={`${idPrefix}-cap-group-${g.key}`}>
          <legend className="mb-1 flex items-center gap-2 p-0 text-xs font-semibold text-fg-dim">
            {t(`adminRoles.group.${g.key}`)}
            {g.key === "admin" && (
              <span className="rounded border border-border px-1 font-normal" data-tip={t("adminRoles.powerfulTip")} data-testid={`${idPrefix}-cap-powerful`}>
                {t("adminRoles.powerful")}
              </span>
            )}
          </legend>
          {g.caps.map(renderItem)}
        </fieldset>
      ))}
    </div>
  );
}

// One editor per scope section, so a role cannot mix vocabularies (the server rejects that too).
// `initial` prefills a duplicate.
function RoleEditor({ onSave, onCancel, pending, initial, scope }: {
  initial?: { name: string; capabilities: string[] };
  scope: "resource" | "tenant";
  onSave: (v: { name: string; capabilities: string[]; scope: "resource" | "tenant" }) => void;
  onCancel?: () => void;
  pending: boolean;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(initial?.name ?? "");
  const [caps, setCaps] = useState<string[]>(initial?.capabilities ?? []);
  const list = scope === "tenant" ? TENANT_CAPABILITIES : CAPABILITIES;
  // The page is long, so the form may open below the viewport.
  const formRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => { formRef.current?.scrollIntoView({ block: "center" }); }, []);
  return (
    <div ref={formRef} className={`flex flex-col gap-2 ${PANEL}`}>
      <label className="flex flex-col gap-1 text-xs text-fg-dim">
            {t("adminRoles.nameLabel")}
            <Input inputSize="sm" className="max-w-xs" value={name} placeholder={t("adminRoles.namePlaceholder")}
              data-testid="role-name-input" onChange={(e) => setName(e.target.value)} />
          </label>
      <CapabilityPicker value={caps} onChange={setCaps} idPrefix="role" list={list} />
      {/* The sentence the row will show, live while the boxes are ticked. */}
      {caps.length > 0 && (
        <p className="m-0 text-xs text-fg-dim" data-testid="role-editor-caps-line">
          {canCannotSentence(t, { roleCapabilities: caps, scope: scope === "tenant" ? "tenant" : "space" })}
        </p>
      )}
      <div className="flex gap-2">
        <Button variant="primary" size="sm" data-testid="role-save" disabled={pending || !name.trim() || caps.length === 0}
          onClick={() => onSave({ name: name.trim(), capabilities: caps, scope })}>{t("common.save")}</Button>
        {onCancel && <Button variant="default" size="sm" onClick={onCancel}>{t("common.cancel")}</Button>}
      </div>
    </div>
  );
}

// An always-visible line of what a role can and cannot do, since hover does not work on touch screens.
// Built from the same closure as the tooltip.
function RoleCapLine({ scope, builtinCapability, roleCapabilities, testId }: {
  scope: "space" | "tenant"; builtinCapability?: string | null; roleCapabilities?: readonly string[] | null; testId: string;
}) {
  const { t } = useTranslation();
  if (!builtinCapability && !roleCapabilities?.length) return null;
  return (
    <p className="m-0 text-xs text-fg-dim" data-testid={testId}>
      {canCannotSentence(t, { builtinCapability, roleCapabilities, scope })}
    </p>
  );
}

// The four presets in ladder order. Moderator is shown as a note under Can edit.
export const PRESET_ROWS = ["viewer", "commenter", "editor", "manager"] as const;

/** A custom role that says exactly what Can comment says gets a hint. Nothing is migrated. */
export function sameAsCommentPreset(caps: readonly string[]): boolean {
  const set = new Set(caps);
  return set.has("comment") && [...set].every((c) => c === "comment" || c === "view");
}

// Shared by built-in and custom rows so both have the same height (only custom rows have icon buttons).
const ROLE_ROW_HEAD = "flex min-h-8 items-center gap-2";
// Same type as other settings section headings.
const SCOPE_CARD_HEADING = "m-0 border-b border-border px-3 py-2 text-sm font-semibold text-foreground";

export function AdminRolesTab() {
  const { t } = useTranslation();
  const roles = useRoles();
  const createRole = useCreateRole();
  const updateRole = useUpdateRole();
  const deleteRole = useDeleteRole();
  // Which section's editor is open, and what it starts from (a preset or role copied, or blank).
  const [creating, setCreating] = useState<"resource" | "tenant" | null>(null);
  const [draftFrom, setDraftFrom] = useState<{ name: string; capabilities: string[] } | undefined>(undefined);
  const startFrom = (scope: "resource" | "tenant", from?: { name: string; capabilities: readonly string[] }) => {
    setDraftFrom(from ? { name: t("adminRoles.copyName", { name: from.name }), capabilities: [...from.capabilities] } : undefined);
    setCreating(scope);
  };
  // The member defaults open in place under the member row, only when asked for.
  const [memberDefaultsOpen, setMemberDefaultsOpen] = useState(false);
  // Capabilities toggle inline, and only the name has an inline rename input.
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  // Deleting a role also deletes its assignments, so it asks for confirmation.
  const [deletingRole, setDeletingRole] = useState<{ id: string; name: string; scope: string; holderCount: number } | null>(null);
  // Deleting a role with holders requires choosing to remove it from them or move them to another role.
  const [holdersChoice, setHoldersChoice] = useState<"remove" | "move">("remove");
  const [moveTarget, setMoveTarget] = useState("");
  // Editing a held role changes access immediately, so it confirms first with the number of assignments.
  const [pendingEdit, setPendingEdit] = useState<{ id: string; name: string; before: string[]; after: string[]; holderCount: number } | null>(null);

  // Default tenant-role presets.
  const { tenantId } = useSession();
  const defaults = useTenantRoleDefaults();
  // `=== false` so a pending or failed entitlement read shows the editor, never a lock.
  // The server still refuses the write (customRoles_not_entitled).
  const entitlements = useEntitlements();
  const customRolesLocked = !entitlements.isError && entitlements.data?.customRoles === false;
  const setDefaults = useSetTenantRoleDefaults();
  // What the member tier confers comes from this tenant's live policy.
  const memberTierCaps = tenantTierCaps(defaults.data?.member).member;
  // Only the capabilities the defaults endpoint stores. A longer list would show switches that save nothing.
  const MEMBER_DEFAULT_CAPS = ["createSpaces", "issueApiKeys"] as const;
  // The member row's sentence. Called only with the policy in hand (see the row).
  const memberCapsText = (policy: { createSpaces: boolean; issueApiKeys: boolean }) => {
    const caps = tenantTierCaps(policy).member ?? [];
    return caps.length
      ? t("adminRoles.memberCan", { caps: caps.map((c) => t(`adminRoles.cap.${c}`)).join(t("adminRoles.capSeparator")) })
      : t("adminRoles.memberCanNothing");
  };

  // The custom roles of tenant scope.
  const tenantRoles = (roles.data?.custom ?? []).filter((r) => r.scope === "tenant");

  // A 403 is not always an entitlement problem: the delegation ceiling also refuses. 409s differ by cause.
  const onError = (e: unknown) => {
    const { status, code } = (e ?? {}) as { status?: number; code?: string };
    const key =
      code === "customRoles_not_entitled" ? "adminRoles.notEntitled"
      : code === "role_name_taken" ? "adminRoles.nameTaken"
      : code === "role_name_reserved" ? "adminRoles.nameReserved"
      : code === "role_has_holders" ? "adminRoles.holdersChanged"
      : code === "capability_not_assignable_at_scope" ? "adminRoles.notAssignableHere"
      : status === 403 ? "adminRoles.notAllowedHere"
      : "toast.actionFailed";
    if (code === "role_has_holders") void roles.refetch();
    notify.error(t(key));
  };
  const commitCaps = (id: string, name: string, caps: string[]) =>
    updateRole.mutate({ id, name, capabilities: caps }, { onSuccess: () => notify.success(t("toast.saved")), onError });

  // Custom-role row, used by both scope sections.
  const [capsOpenId, setCapsOpenId] = useState<string | null>(null); // which row shows its editing grid
  const renderCustomRole = (r: { id: string; name: string; capabilities: string[]; scope: string; holderCount?: number }) => {
    const commitRename = () => {
      if (renamingId !== r.id) return; // Enter already committed, so the trailing blur is a no-op
      const v = renameValue.trim();
      setRenamingId(null);
      if (!v || v === r.name) return;
      updateRole.mutate({ id: r.id, name: v, capabilities: r.capabilities }, {
        onSuccess: () => notify.success(t("toast.saved")),
        onError,
      });
    };
    return (
      <div key={r.id} className="flex flex-col gap-1" data-testid="custom-role-row">
        <div className={`${ROLE_ROW_HEAD} text-sm`}>
          {renamingId === r.id ? (
            <Input inputSize="sm" className="max-w-xs" value={renameValue} autoFocus
              aria-label={t("adminRoles.nameLabel")} data-testid="role-rename-input"
              onChange={(e) => setRenameValue(e.target.value)}
              onBlur={commitRename}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitRename();
                else if (e.key === "Escape") setRenamingId(null);
              }} />
          ) : (
            <>
              {/* Hovering the name shows what the role can do. */}
              <RoleTip origin="role" scope={r.scope === "tenant" ? "tenant" : "space"} roleCapabilities={r.capabilities} testId={`role-tip-${r.name}`}>
                <span className="font-medium">{r.name}</span>
              </RoleTip>
              <RoleBadges />
              {(r.holderCount ?? 0) > 0 && (
                <span className="text-xs text-fg-dim" data-testid="role-holder-count">{t("adminRoles.holderCount", { count: r.holderCount })}</span>
              )}
              <IconButton aria-label={t("adminRoles.rename")} data-tip={t("adminRoles.rename")} data-testid="role-rename"
                onClick={() => { setRenamingId(r.id); setRenameValue(r.name); }}><Pencil size={14} /></IconButton>
              {!customRolesLocked && <IconButton aria-label={t("adminRoles.copyFrom", { name: r.name })} data-tip={t("adminRoles.copyFrom", { name: r.name })} data-testid="role-duplicate"
                onClick={() => startFrom(r.scope === "tenant" ? "tenant" : "resource", r)}><Copy size={14} /></IconButton>}
              <IconButton aria-label={t("adminRoles.editCaps")} data-tip={t("adminRoles.editCaps")} data-testid="role-edit-caps"
                onClick={() => setCapsOpenId(capsOpenId === r.id ? null : r.id)}><SlidersHorizontal size={14} /></IconButton>
            </>
          )}
          <span className="flex-1" />
          {/* Danger-styled, with a confirm: assignments are deleted with the role. */}
          <IconButton aria-label={t("adminRoles.delete")} data-testid="role-delete" variant="danger"
            onClick={() => { setHoldersChoice("remove"); setMoveTarget(""); setDeletingRole({ id: r.id, name: r.name, scope: r.scope, holderCount: r.holderCount ?? 0 }); }}><Trash2 size={14} /></IconButton>
        </div>
        <RoleCapLine scope={r.scope === "tenant" ? "tenant" : "space"} roleCapabilities={r.capabilities} testId="role-caps-line" />
        {r.scope !== "tenant" && sameAsCommentPreset(r.capabilities) && (
          <p className="m-0 text-xs text-fg-dim" data-testid="role-same-as-commenter">{t("adminRoles.sameAsCommenter", { name: roleDisplayName({ builtin: "commenter" }, t) })}</p>
        )}
        {/* The grid only shows while editing. */}
        {capsOpenId === r.id && (
          <CapabilityPicker
            value={r.capabilities}
            idPrefix="custom"
            list={r.scope === "tenant" ? TENANT_CAPABILITIES : CAPABILITIES}
            disabled={updateRole.isPending}
            lockLast
            onChange={(caps) => {
              if (caps.length === 0) return; // never PUT an empty bundle (lockLast guards this too)
              if ((r.holderCount ?? 0) > 0) {
                setPendingEdit({ id: r.id, name: r.name, before: r.capabilities, after: caps, holderCount: r.holderCount ?? 0 });
                return;
              }
              commitCaps(r.id, r.name, caps);
            }}
          />
        )}
      </div>
    );
  };

  return (
    <SettingsPane width="wide" testId="admin-roles" title={t("adminRoles.title")} description={t("adminRoles.intro")}>
      {customRolesLocked && (
        <UpgradeNotice kind="entitlement" isAdmin testId="roles-upgrade" lever="customRoles"
          title={t("adminRoles.lockedTitle")} body={t("adminRoles.lockedBody")} />
      )}

      {/* Two scope sections, built-ins first. The `member` switches are the tenant defaults
          (tenant#space_creator wildcard / api_key_issue). */}
      <div className="mb-2 flex flex-col gap-4" data-testid="roles-list">
        {/* A failed load is shown as such, never as an empty list. */}
        {roles.isError ? (
          <LoadFailed testId="roles-failed" onRetry={() => { void roles.refetch(); }} />
        ) : (<>
        {/* Space/page roles first, then workspace roles. */}
        <section className="rounded-md border border-border">  {/* a section frame and no row: the resource-scope surface (border only, unpainted) */}
          <h3 className={SCOPE_CARD_HEADING} data-testid="roles-section-resource">{t("adminRoles.sectionResource")}</h3>
          <p className="m-0 border-b border-border px-3 py-2 text-xs text-fg-dim" data-testid="roles-assign-resource">
            {t("adminRoles.assignResource")} <Link className="underline" to="/admin/spaces" data-testid="roles-assign-resource-link">{t("adminRoles.assignResourceLink")}</Link>
          </p>
          {/* Bounded height with inner scroll, since this list grows with the tenant's roles. */}
          <ScrollBox className="flex flex-col gap-2 p-3" data-testid="roles-list-resource">
          {PRESET_ROWS.map((name) => {
            const r = (roles.data?.builtIn ?? []).find((b) => b.name === name);
            if (!r) return null;
            const label = roleDisplayName({ builtin: r.name }, t);
            return (
            <div key={r.name} className="flex flex-col gap-1" data-testid={`builtin-role-${r.name}`}>
              <div className={ROLE_ROW_HEAD}>
                {/* Hovering the name shows what the role can do. */}
                <RoleTip origin="role" scope="space" builtinCapability={nounCapability(r.name)} testId={`role-tip-${r.name}`}>
                  <span className="text-sm font-medium">{label}</span>
                </RoleTip>
                <RoleBadges builtIn />
                <span className="flex-1" />
                {/* A custom role starts as a copy of a preset (the displayed bundle). */}
                {!customRolesLocked && (
                  <IconButton aria-label={t("adminRoles.copyFrom", { name: label })} data-tip={t("adminRoles.copyFrom", { name: label })}
                    data-testid={`role-copy-${r.name}`} onClick={() => startFrom("resource", { name: label, capabilities: r.capabilities })}><Copy size={14} /></IconButton>
                )}
              </div>
              <RoleCapLine scope="space" builtinCapability={nounCapability(r.name)} testId="role-caps-line" />
              {/* Moderation is an add-on on Can edit, stored as the moderator row. */}
              {r.name === "editor" && (
                <p className="m-0 text-xs text-fg-dim" data-testid="role-moderator-addon-note">
                  {t("adminRoles.moderatorAddonNote", { moderator: roleDisplayName({ builtin: "moderator" }, t), full: roleDisplayName({ builtin: "manager" }, t) })}
                </p>
              )}
            </div>
            );
          })}
          {(roles.data?.custom ?? []).filter((r) => r.scope !== "tenant").map(renderCustomRole)}
          {customRolesLocked ? null : creating === "resource" ? (
            <RoleEditor scope="resource" pending={createRole.isPending} initial={draftFrom} key={draftFrom?.name ?? "new-resource"}
              onCancel={() => setCreating(null)}
              onSave={(v) => createRole.mutate(v, { onSuccess: () => { notify.success(t("toast.saved")); setCreating(null); }, onError })} />
          ) : (
            <Button variant="default" size="sm" className="w-fit" data-testid="role-create" onClick={() => startFrom("resource")}>{t("adminRoles.createBlank")}</Button>
          )}
          </ScrollBox>
        </section>
        <section className="rounded-md border border-border">  {/* a section frame and no row (same as above) */}
          <h3 className={SCOPE_CARD_HEADING} data-testid="roles-section-tenant">{t("adminRoles.sectionTenant")}</h3>
          {/* Where this kind of role is assigned, with a link there. */}
          <p className="m-0 border-b border-border px-3 py-2 text-xs text-fg-dim" data-testid="roles-assign-tenant">
            {t("adminRoles.assignTenant")} <Link className="underline" to="/admin/members" data-testid="roles-assign-tenant-link">{t("adminRoles.assignTenantLink")}</Link>
          </p>
          <ScrollBox className="flex flex-col gap-2 p-3" data-testid="roles-list-tenant">
          <div className="flex flex-col gap-1" data-testid="builtin-role-member">
            <div className={ROLE_ROW_HEAD}>
              <RoleTip origin="role" scope="tenant" roleCapabilities={memberTierCaps} testId="role-tip-member">
                <span className="text-sm font-medium">{roleDisplayName({ builtin: "member" }, t)}</span>
              </RoleTip>
              <RoleBadges builtIn />
              <span className="flex-1" />
              <Button variant="default" size="sm" data-testid="member-defaults-toggle" aria-expanded={memberDefaultsOpen}
                onClick={() => setMemberDefaultsOpen((o) => !o)}>{memberDefaultsOpen ? t("adminRoles.memberDefaultsDone") : t("adminRoles.memberDefaultsChange")}</Button>
            </div>
            {/* A workspace policy, so the switches stay closed until asked for. A failed or pending
                read is not shown as "members can do nothing". */}
            {defaults.isError ? (
              <LoadFailed testId="member-defaults-failed" onRetry={() => { void defaults.refetch(); }} />
            ) : defaults.data ? (
              <p className="m-0 text-xs text-fg-dim" data-testid="role-caps-line">
                {memberCapsText(defaults.data.member)}
              </p>
            ) : null}
            {memberDefaultsOpen && (
              <div data-testid="member-defaults">
                <CapabilityPicker
                  value={[
                    ...((defaults.data?.member.createSpaces ?? true) ? ["createSpaces"] : []),
                    // Default off: provisioning seeds no member tuple, so issuance starts admin-only.
                    ...((defaults.data?.member.issueApiKeys ?? false) ? ["issueApiKeys"] : []),
                  ]}
                  idPrefix="member-defaults"
                  list={MEMBER_DEFAULT_CAPS}
                  // An authz control must not guess its state: disabled until the defaults have loaded.
                  disabled={!defaults.data || setDefaults.isPending}
                  onChange={(caps) => setDefaults.mutate({ memberCreateSpaces: caps.includes("createSpaces"), memberIssueApiKeys: caps.includes("issueApiKeys") }, {
                    onSuccess: () => notify.success(t("toast.saved")),
                    onError,
                  })}
                />
              </div>
            )}
          </div>
          <div className="flex flex-col gap-1" data-testid="builtin-role-admin">
            <div className={ROLE_ROW_HEAD}>
              {/* The effective tier table is the display source. */}
              <RoleTip origin="role" scope="tenant" roleCapabilities={TENANT_TIER_CAPS.admin} testId="role-tip-admin">
                <span className="text-sm font-medium">{roleDisplayName({ builtin: "admin" }, t)}</span>
              </RoleTip>
              <RoleBadges builtIn />
            </div>
            <RoleCapLine scope="tenant" roleCapabilities={TENANT_TIER_CAPS.admin} testId="role-caps-line" />
          </div>
          {(roles.data?.custom ?? []).filter((r) => r.scope === "tenant").map(renderCustomRole)}
          {customRolesLocked ? null : creating === "tenant" ? (
            <RoleEditor scope="tenant" pending={createRole.isPending} initial={draftFrom} key={draftFrom?.name ?? "new-tenant"}
              onCancel={() => setCreating(null)}
              onSave={(v) => createRole.mutate(v, { onSuccess: () => { notify.success(t("toast.saved")); setCreating(null); }, onError })} />
          ) : (
            <Button variant="default" size="sm" className="w-fit" data-testid="role-create-tenant" onClick={() => startFrom("tenant")}>{t("adminRoles.createBlank")}</Button>
          )}
          </ScrollBox>
        </section>
        {(roles.data?.custom.length ?? 0) === 0 && <p className="m-0 text-xs text-fg-dim">{t("adminRoles.customEmpty")}</p>}
        </>)}
      </div>

      {/* This tab defines roles. They are assigned on a space's Members tab or the Members page.
          Groups take a role like a person does (one assignment on `group:<id>#member`). */}
      {/* The role-delete confirm: names the role, danger tone. */}
      <ConfirmDialog
        open={deletingRole !== null}
        title={t("adminRoles.deleteTitle")}
        message={!deletingRole ? "" : deletingRole.holderCount > 0
          ? t("adminRoles.deleteHolders", { name: deletingRole.name, count: deletingRole.holderCount })
          : t("adminRoles.deleteConfirm", { name: deletingRole.name })}
        warning={deletingRole && deletingRole.holderCount > 0 ? (() => {
          // Only a custom role of the same scope can take the holders.
          const targets = (roles.data?.custom ?? []).filter((x) => x.scope === deletingRole.scope && x.id !== deletingRole.id);
          return (
            <div className="mt-2 flex flex-col gap-2" data-testid="role-delete-holders">
              <RadioGroup
                value={holdersChoice}
                onChange={(v) => { setHoldersChoice(v as "remove" | "move"); if (v === "move" && !moveTarget) setMoveTarget(targets[0]?.id ?? ""); }}
                ariaLabel={t("adminRoles.deleteTitle")}
                testId="role-delete-holders"
                options={[
                  { value: "remove", label: t("adminRoles.holdersRemove") },
                  { value: "move", label: t("adminRoles.holdersMove"), disabled: targets.length === 0 },
                ]}
              />
              {!roles.isError && targets.length === 0 && <p className="m-0 text-xs text-fg-dim" data-testid="role-delete-no-target">{t("adminRoles.holdersMoveNone")}</p>}
              {holdersChoice === "move" && targets.length > 0 && (
                <Select
                  value={moveTarget}
                  onChange={setMoveTarget}
                  ariaLabel={t("adminRoles.holdersMoveTarget")}
                  testId="role-delete-move-target"
                  size="sm"
                  options={targets.map((x) => ({
                    value: x.id,
                    label: x.name,
                    hint: <RoleCaps origin="role" scope={x.scope === "tenant" ? "tenant" : "space"} roleCapabilities={x.capabilities} />,
                  }))}
                />
              )}
            </div>
          );
        })() : undefined}
        confirmLabel={t("adminRoles.delete")}
        confirmTestId="role-delete-confirm"
        pending={deleteRole.isPending}
        onClose={() => setDeletingRole(null)}
        onConfirm={() => {
          if (!deletingRole) return;
          const decision = deletingRole.holderCount === 0 ? {} : holdersChoice === "move" ? { moveTo: moveTarget } : { holders: "remove" as const };
          deleteRole.mutate({ id: deletingRole.id, ...decision }, { onSuccess: () => notify.success(t("adminRoles.deleted")), onError });
          setDeletingRole(null);
        }}
      />
      <ConfirmDialog
        open={pendingEdit !== null}
        title={t("adminRoles.editImpactTitle")}
        tone={pendingEdit && pendingEdit.before.some((c) => !pendingEdit.after.includes(c)) ? "danger" : "primary"}
        message={pendingEdit ? t("adminRoles.editImpactBody", { name: pendingEdit.name, count: pendingEdit.holderCount }) : ""}
        warning={pendingEdit ? (
          <ul className="m-0 mt-2 flex list-none flex-col gap-1 p-0 text-sm" data-testid="role-edit-impact-diff">
            {pendingEdit.after.filter((c) => !pendingEdit.before.includes(c)).map((c) => (
              <li key={`+${c}`} data-testid="role-edit-impact-added">{t("adminRoles.editImpactAdded", { cap: t(`adminRoles.cap.${c}`) })}</li>
            ))}
            {pendingEdit.before.filter((c) => !pendingEdit.after.includes(c)).map((c) => (
              <li key={`-${c}`} data-testid="role-edit-impact-removed">{t("adminRoles.editImpactRemoved", { cap: t(`adminRoles.cap.${c}`) })}</li>
            ))}
          </ul>
        ) : undefined}
        confirmLabel={t("adminRoles.editImpactConfirm")}
        confirmTestId="role-edit-impact-confirm"
        onClose={() => setPendingEdit(null)}
        onConfirm={() => {
          if (!pendingEdit) return;
          commitCaps(pendingEdit.id, pendingEdit.name, pendingEdit.after);
          setPendingEdit(null);
        }}
      />
    </SettingsPane>
  );
}
