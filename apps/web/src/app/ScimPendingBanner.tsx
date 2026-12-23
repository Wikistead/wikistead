import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { NoticeBand } from "../ui/NoticeBand";
import { usePendingRemovalNotice } from "../data/queries";
import { useSession } from "../session/SessionProvider";
import { DOCS_ORIGIN } from "./product-name";

/** Docs page on recovering a workspace with no administrator. */
export const RECOVERY_GUIDE_URL = `${DOCS_ORIGIN}/guides/troubleshooting/#sign-in`;

// Fixed key: only one such banner applies to a signed-in user at a time.
const DISMISSED_KEY = "scim-pending-banner-dismissed";

// Banner for a deferred SCIM removal, shown to every member since the pending one may be the only
// administrator. Like the email, it does not say who is affected or how many admins remain.
//
// Dismissal lasts for the session and is cleared when the removal resolves, so a later one shows.
export function ScimPendingBanner() {
  const { t } = useTranslation();
  const { isAdmin } = useSession();
  const { data: pending } = usePendingRemovalNotice();
  const [dismissed, setDismissed] = useState(
    () => { try { return sessionStorage.getItem(DISMISSED_KEY) === "1"; } catch { return false; } },
  );
  useEffect(() => {
    // `undefined` means still loading. Only `false` means the removal is gone.
    if (pending !== false) return;
    setDismissed(false);
    try { sessionStorage.removeItem(DISMISSED_KEY); } catch { /* private mode / storage disabled */ }
  }, [pending]);
  if (!pending || dismissed) return null;
  const dismiss = () => {
    setDismissed(true);
    try { sessionStorage.setItem(DISMISSED_KEY, "1"); } catch { /* private mode / storage disabled */ }
  };
  return (
    <NoticeBand
      kind="info" title={t("members.pendingBannerTitle")} role="status" testId="scim-pending-banner"
      onDismiss={dismiss} dismissLabel={t("common.close")}
    >
      {t(isAdmin ? "members.pendingBannerBodyAdmin" : "members.pendingBannerBodyMember")}{" "}
      <a href={RECOVERY_GUIDE_URL} target="_blank" rel="noreferrer" className="underline" data-testid="scim-pending-banner-guide">
        {t("members.pendingBannerGuide")}
      </a>
    </NoticeBand>
  );
}
