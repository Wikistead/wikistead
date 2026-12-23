import { useTranslation } from "react-i18next";

// Warns the person sharing a never-published page that recipients see the published body, which is
// empty. Shown only on a definite answer, so never while loading or after a failed read.
export function showDraftLinkNotice(published: { publishedAt?: string | null } | null | undefined, failed: boolean): boolean {
  return !failed && !!published && !published.publishedAt;
}

export function DraftLinkNotice() {
  const { t } = useTranslation();
  return <p className="m-0 mb-2 text-xs text-fg-dim" data-testid="links-on-draft">{t("shareAccess.linksOnDraft")}</p>;
}
