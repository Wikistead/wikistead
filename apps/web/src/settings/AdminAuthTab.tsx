import { useTranslation } from "react-i18next";
import { AdminEnrollmentSection } from "./AdminEnrollmentSection";
import { AdminSignInMethodsSection } from "./AdminSignInMethodsSection";
import { useLoginMethods } from "../data/queries";
import { SettingsPane } from "./SettingsShell";

// Workspace sign-in settings: sign-in methods, policies over all of them (SSO, two-factor), and auto-join.
export function AdminAuthTab() {
  const { t } = useTranslation();
  // The tab is also open to `manage_connections`, but enrolment routes are admin-only. A failed fetch
  // keeps that section hidden.
  const loginMethods = useLoginMethods();
  const canManageStance = !loginMethods.isError && loginMethods.data?.canManageStance !== false;
  // No standing warning. Each action that can remove a sign-in method confirms on its own.
  return (
    <SettingsPane width="page" testId="admin-auth" title={t("adminAuth.title")} description={t("adminAuth.body")}>
      <AdminSignInMethodsSection />

      {canManageStance && <AdminEnrollmentSection />}
    </SettingsPane>
  );
}
