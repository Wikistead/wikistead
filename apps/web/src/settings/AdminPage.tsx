import { Navigate, Outlet, Route, Routes } from "react-router-dom";
import { useTranslation } from "react-i18next";
import {
  Building2, ChartColumn, CreditCard, Flag, Gauge, Globe, History as HistoryIcon, KeyRound, Library, Link2, LogIn, Network,
  Palette, ScrollText, Puzzle, Sparkles, UserCog, Users, Webhook,
} from "lucide-react";
import { AppShell } from "../app/AppShell";
import { LoginScreen } from "../app/LoginScreen";
import { useSession } from "../session/SessionProvider";
import { MembersPage } from "./MembersPage";
import { AdminSpacesTab } from "./AdminSpacesTab";
import { TenantBrandingTab } from "./TenantBrandingTab";
import { AdminAuthTab } from "./AdminAuthTab";
import { AdminSignInTestResult } from "./AdminSignInTestResult";
import { AdminApiTab } from "./AdminApiTab";
import { AdminWebhooksTab } from "./AdminWebhooksTab";
import { AdminAuditTab } from "./AdminAuditTab";
import { AdminRolesTab } from "./AdminRolesTab";
import { AdminAnalyticsTab } from "./AdminAnalyticsTab";
import { AdminScimTab } from "./AdminScimTab";
import { AdminDomainsTab } from "./AdminDomainsTab";
import { AdminPublicTab } from "./AdminPublicTab";
import { AdminBillingTab } from "./AdminBillingTab";
import { AdminOrphanDraftsTab } from "./AdminOrphanDraftsTab";
import { AdminAiTab } from "./AdminAiTab";
import { AdminRetentionTab } from "./AdminRetentionTab";
import { AdminExtensionsTab } from "./AdminExtensionsTab";
import { AdminModerationTab } from "./AdminModerationTab";
import { AdminWorkspaceTab } from "./AdminWorkspaceTab";
import { SettingsShell, SettingsDenied, landingTab, type SettingsTab } from "./SettingsShell";
import { useAdminSurfaces, useBranding } from "../data/queries";
import { FullPageLoader } from "../ui/FullPageLoader";
import { LoadFailed } from "../ui/LoadFailed";

// Tenant admin console. Refusals are 403 and not 404: the admin area's existence is not secret, and every
// action is re-checked server-side. Tabs, the landing redirect and direct links all render from
// GET /admin/surfaces.
/**
 * Rail sections in order. The tab list follows the same order, since the shell draws a heading wherever
 * the section changes.
 */
const ADMIN_GROUPS = ["workspace", "access", "content", "integrations", "records", "usage"] as const;
type AdminGroup = (typeof ADMIN_GROUPS)[number];

type AdminTabKey =
  | "workspace" | "branding" | "domains"
  | "members" | "roles" | "auth" | "scim"
  | "spaces" | "public" | "retention"
  | "moderation"
  | "api" | "webhooks" | "ai" | "extensions"
  | "audit" | "analytics"
  | "usage" | "billing";

/**
 * Section and rail icon per tab. A full Record, so a tab without either is a compile error.
 */
const ADMIN_TAB_META: Record<AdminTabKey, { group: AdminGroup; icon: NonNullable<SettingsTab["icon"]> }> = {
  workspace: { group: "workspace", icon: Building2 },
  branding: { group: "workspace", icon: Palette },
  domains: { group: "workspace", icon: Link2 },
  members: { group: "access", icon: Users },
  roles: { group: "access", icon: UserCog },
  auth: { group: "access", icon: LogIn },
  scim: { group: "access", icon: Network },
  spaces: { group: "content", icon: Library },
  public: { group: "content", icon: Globe },
  retention: { group: "content", icon: HistoryIcon },
  moderation: { group: "content", icon: Flag },
  api: { group: "integrations", icon: KeyRound },
  webhooks: { group: "integrations", icon: Webhook },
  ai: { group: "integrations", icon: Sparkles },
  extensions: { group: "integrations", icon: Puzzle },
  audit: { group: "records", icon: ScrollText },
  analytics: { group: "records", icon: ChartColumn },
  usage: { group: "usage", icon: Gauge },
  billing: { group: "usage", icon: CreditCard },
};

/**
 * Where /admin lands: Members when it is open, otherwise the first open tab in rail order.
 */
const ADMIN_LANDING_TAB: AdminTabKey = "members";

function useAdminTabs(): SettingsTab[] {
  const { t } = useTranslation();
  const tabs: { key: AdminTabKey; label: string; to: string }[] = [
    // Workspace
    { key: "workspace", label: t("adminNav.workspace"), to: "/admin/workspace" }, // General: the danger zone sits at its foot
    { key: "branding", label: t("adminNav.branding"), to: "/admin/branding" },
    { key: "domains", label: t("adminNav.domains"), to: "/admin/domains" },
    // Users & access
    { key: "members", label: t("adminNav.members"), to: "/admin/members" },
    { key: "roles", label: t("adminNav.roles"), to: "/admin/roles" },
    { key: "auth", label: t("adminNav.auth"), to: "/admin/auth" },
    { key: "scim", label: t("adminNav.scim"), to: "/admin/scim" }, // mint the IdP's token
    // Content
    { key: "spaces", label: t("adminNav.spaces"), to: "/admin/spaces" },
    { key: "public", label: t("adminNav.public"), to: "/admin/public" },
    { key: "retention", label: t("adminNav.retention"), to: "/admin/retention" },
    // Orphaned drafts are a section of Members; /admin/orphan-drafts stays routed for existing links.
    { key: "moderation", label: t("adminNav.moderation"), to: "/admin/moderation" },
    // Integrations
    { key: "api", label: t("adminNav.api"), to: "/admin/api" },
    { key: "webhooks", label: t("adminNav.webhooks"), to: "/admin/webhooks" },
    { key: "ai", label: t("adminNav.ai"), to: "/admin/ai" },
    { key: "extensions", label: t("adminNav.extensions"), to: "/admin/extensions" },
    // Records
    { key: "audit", label: t("adminNav.audit"), to: "/admin/audit" },
    { key: "analytics", label: t("adminNav.analytics"), to: "/admin/analytics" }, // tenant roll-up
    // Usage
    // Mutually exclusive: the server lists exactly one of these (see admin-surfaces.ts).
    { key: "usage", label: t("adminNav.usage"), to: "/admin/billing" },
    { key: "billing", label: t("adminNav.billing"), to: "/admin/billing" },
  ];
  return tabs.map((tab) => ({
    ...tab,
    icon: ADMIN_TAB_META[tab.key].icon,
    group: t(`adminNav.groups.${ADMIN_TAB_META[tab.key].group}`),
  }));
}

function AdminLayout() {
  const { t } = useTranslation();
  const { status, logout } = useSession();
  const tabs = useAdminTabs();
  const surfaces = useAdminSurfaces();
  // The rail title names the workspace (branding display name). Without one, or if the branding read
  // fails, it shows the bare title.
  const branding = useBranding();
  const workspaceName = branding.isError ? undefined : branding.data?.displayName?.trim();

  if (status === "loading") return <AppShell><FullPageLoader /></AppShell>;
  if (status === "anon") return <LoginScreen />;
  if (surfaces.isLoading) return <AppShell onLogout={logout}><FullPageLoader /></AppShell>;
  // A failed read is different from an empty answer, so show the error instead of "forbidden". Checked before the
  // empty-list branch below.
  if (surfaces.isError) {
    return (
      <AppShell onLogout={logout}>
        <LoadFailed testId="admin-surfaces-failed" variant="page" onRetry={() => { void surfaces.refetch(); }} />
      </AppShell>
    );
  }
  const open = surfaces.data ?? [];
  if (open.length === 0) return <AppShell onLogout={logout}><SettingsDenied kind="forbidden" /></AppShell>;

  return (
    <AppShell onLogout={logout}>
      <SettingsShell
        title={workspaceName ? `${t("adminNav.title")} · ${workspaceName}` : t("adminNav.title")}
        tabs={tabs.filter((tab) => open.includes(tab.key))}
        // Every signed-in user has account settings, so this link is always offered.
        crossLink={{ to: "/settings/account", label: t("accountNav.title") }}
      >
        <Outlet />
      </SettingsShell>
    </AppShell>
  );
}

// Renders the tab only if the server listed the surface, so a direct link to a closed tab gets a clear
// refusal. `name` may list several ids: the billing route is `usage` or `billing`.
function Surface({ name, children }: { name: string | string[]; children: React.ReactNode }) {
  const surfaces = useAdminSurfaces();
  if (surfaces.isLoading) return <FullPageLoader />;
  // As in AdminLayout, a failed read is shown as an error. It is not a refusal.
  if (surfaces.isError) {
    return <LoadFailed testId="admin-surface-failed" variant="page" onRetry={() => { void surfaces.refetch(); }} />;
  }
  const names = Array.isArray(name) ? name : [name];
  if (!names.some((n) => (surfaces.data ?? []).includes(n))) return <SettingsDenied kind="forbidden" />;
  return <>{children}</>;
}

// Where /admin lands: members when open to this caller, otherwise the first open surface in tab order.
function AdminIndexRedirect() {
  const tabs = useAdminTabs();
  const surfaces = useAdminSurfaces();
  if (surfaces.isLoading) return <FullPageLoader />;
  // Likewise, a failed read is shown and does not redirect to "forbidden".
  if (surfaces.isError) {
    return <LoadFailed testId="admin-index-failed" variant="page" onRetry={() => { void surfaces.refetch(); }} />;
  }
  const open = surfaces.data ?? [];
  const first = landingTab(tabs, open, ADMIN_LANDING_TAB);
  if (!first) return <SettingsDenied kind="forbidden" />;
  return <Navigate to={first.to.replace(/^\/admin\//, "")} replace />;
}

// AdminRoot renders its own <Routes> (relative to /admin/*) so the console can be lazy-loaded.
export function AdminRoot() {
  return (
    <Routes>
      <Route element={<AdminLayout />}>
        <Route index element={<AdminIndexRedirect />} />
        <Route path="members" element={<Surface name="members"><MembersPage /></Surface>} />
        <Route path="spaces" element={<Surface name="spaces"><AdminSpacesTab /></Surface>} />
        <Route path="branding" element={<Surface name="branding"><TenantBrandingTab /></Surface>} />
        <Route path="auth" element={<Surface name="auth"><AdminAuthTab /></Surface>} />
        {/* Where a test sign-in lands, inside the sign-in methods tab it belongs to. */}
        <Route path="auth/test-result/:resultId" element={<Surface name="auth"><AdminSignInTestResult /></Surface>} />
        <Route path="api" element={<Surface name="api"><AdminApiTab /></Surface>} />
        <Route path="webhooks" element={<Surface name="webhooks"><AdminWebhooksTab /></Surface>} />
        <Route path="audit" element={<Surface name="audit"><AdminAuditTab /></Surface>} />
        <Route path="analytics" element={<Surface name="analytics"><AdminAnalyticsTab /></Surface>} />
        <Route path="scim" element={<Surface name="scim"><AdminScimTab /></Surface>} />
        <Route path="domains" element={<Surface name="domains"><AdminDomainsTab /></Surface>} />
        <Route path="workspace" element={<Surface name="workspace"><AdminWorkspaceTab /></Surface>} />
        <Route path="roles" element={<Surface name="roles"><AdminRolesTab /></Surface>} />
        {/* The embed allowlist is part of the Web publishing & embeds tab, so old links redirect there. */}
        <Route path="embeds" element={<Navigate to="/admin/public" replace />} />
        <Route path="public" element={<Surface name="public"><AdminPublicTab /></Surface>} />
        <Route path="moderation" element={<Surface name="moderation"><AdminModerationTab /></Surface>} />
        <Route path="billing" element={<Surface name={["usage", "billing"]}><AdminBillingTab /></Surface>} />
        <Route path="orphan-drafts" element={<Surface name="orphans"><AdminOrphanDraftsTab /></Surface>} />
        <Route path="ai" element={<Surface name="ai"><AdminAiTab /></Surface>} />
        <Route path="retention" element={<Surface name="retention"><AdminRetentionTab /></Surface>} />
        <Route path="extensions" element={<Surface name="extensions"><AdminExtensionsTab /></Surface>} />
      </Route>
    </Routes>
  );
}
