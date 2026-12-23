import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { LoadFailed } from "./LoadFailed";
import { Link2 } from "lucide-react";
import { usePage } from "../data/queries";
import { notify } from "./toast";
import { Button } from "./Button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "../components/ui/dialog";
import { useSession } from "../session/SessionProvider";
import { ShareSection, PageInviteSection, PagePeopleSection, GeneralAccessSection, PageCommentSettings } from "./ShareAccessSections";
import { GuestLinkPanel } from "./GuestLinks";

/** The parts of the share dialog `initialSection` can scroll to. */
export type ShareDialogSection = "invite" | "people" | "general" | "links" | "comments";

// The share dialog. Page managers get the invite box, people with access, general access with guest
// link settings, comment settings and a footer. Restrictions and freeze live in the page's ⋯ menu.
// Editors who may create links see only the guest links and copy-link footer, and a space dialog adds
// the space warning. The server re-checks every call.
export function ShareDialog({ pageId, spaceId, onClose, initialSection, onOpenRestrictions, onOpenFreeze }: {
  pageId?: string | null;
  spaceId?: string | null;
  onClose: () => void;
  initialSection?: ShareDialogSection;
  /** Opens the page's restrictions (⋯ menu). Offered from the people list when some exist. */
  onOpenRestrictions?: () => void;
  /** Opens the page's freeze setting (⋯ menu). Offered from general access when the page is frozen. */
  onOpenFreeze?: () => void;
}) {
  const { t } = useTranslation();
  // Exactly one of page/space identifies the resource. Space links open the whole space (added pages
  // auto-publish), which is shown as a warning.
  const resource = pageId ? ({ type: "page", id: pageId } as const) : spaceId ? ({ type: "space", id: spaceId } as const) : null;
  const isSpace = !pageId && !!spaceId;
  const open = resource !== null;
  // Member sections render when the page's canManage is true. A failed read shows a retry and never
  // the non-manager view.
  const { data: page, isError: pageError, refetch: refetchPage } = usePage(pageId ?? "");
  const canManage = !!pageId && page?.canManage === true;

  // The tenant's canonical origin for copied links. null (no custom domain) keeps this host.
  const { canonicalOrigin } = useSession();
  const origin = canonicalOrigin ?? location.origin;
  const memberUrl = pageId ? `${origin}/p/${pageId}` : spaceId ? `${origin}/spaces/${spaceId}` : "";
  const copyMemberLink = async () => {
    try { await navigator.clipboard.writeText(memberUrl); notify.success(t("toast.memberLinkCopied")); }
    catch { notify.error(t("toast.actionFailed")); }
  };

  const [commentsOpen, setCommentsOpen] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) { setCommentsOpen(false); return; }
    if (initialSection === "comments") setCommentsOpen(true);
  }, [open, initialSection]);
  useEffect(() => {
    if (!open || !initialSection) return;
    const id = requestAnimationFrame(() => {
      bodyRef.current?.querySelector<HTMLElement>(`[data-share-section="share-${initialSection}"], [data-share-subsection="share-${initialSection}"]`)?.scrollIntoView?.({ block: "start" });
    });
    return () => cancelAnimationFrame(id);
  }, [open, initialSection, canManage, commentsOpen]);

  // Leaving for another screen (space member settings, the ⋯ dialogs) closes this dialog first.
  const leave = (then?: () => void) => () => { onClose(); then?.(); };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      {/* Focus the container (tabIndex=-1) instead of the first tabbable, so opening with the mouse
          shows no focus ring. A flex column: header and footer stay fixed and the body scrolls. */}
      <DialogContent data-testid="share-dialog" onOpenAutoFocus={(e) => { e.preventDefault(); (e.target as HTMLElement | null)?.focus?.(); }} className="flex max-h-[85dvh] flex-col sm:max-w-[600px]">
        <DialogHeader>
          <DialogTitle>{isSpace ? t("shareDialog.spaceTitle") : page?.title ? t("shareDialog.titleNamed", { title: page.title }) : t("shareDialog.title")}</DialogTitle>
        </DialogHeader>

        {/* px-1: the scroller clips focus rings on flush controls otherwise. */}
        <div ref={bodyRef} className="-mx-1 min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-1 pb-1" data-testid="share-dialog-body">
          {pageId && pageError && !page && (
            <div className="mb-4"><LoadFailed testId="share-page-failed" onRetry={() => { void refetchPage(); }} /></div>
          )}
          {canManage && pageId && page && (
            <>
              <PageInviteSection pageId={pageId} page={page} open={open} />
              <PagePeopleSection pageId={pageId} page={page} open={open} onNavigate={onClose}
                onOpenRestrictions={onOpenRestrictions ? leave(onOpenRestrictions) : undefined} />
              <GeneralAccessSection pageId={pageId} page={page} open={open} origin={origin} onNavigate={onClose}
                onOpenFreeze={onOpenFreeze ? leave(onOpenFreeze) : undefined} />
              <PageCommentSettings pageId={pageId} open={open} expanded={commentsOpen} onExpandedChange={setCommentsOpen} />
            </>
          )}
          {pageId && page && !canManage && (
            <p className="m-0 mb-4 text-xs text-fg-dim" data-testid="share-manage-only">{t("shareAccess.manageOnlyHint")}</p>
          )}
          {resource && !canManage && (
            <ShareSection id="share-links" heading={t("shareAccess.linksTitle")} testId="share-section-links">
              {isSpace && (
                <div data-testid="share-space-warning" className="mb-3 rounded-md border border-[var(--border)] bg-[color-mix(in_srgb,var(--accent)_8%,transparent)] px-3 py-2 text-xs text-fg-dim">
                  {t("shareDialog.spaceWarning")}
                </div>
              )}
              <GuestLinkPanel resource={resource} origin={origin} open={open} />
            </ShareSection>
          )}
        </div>

        <DialogFooter className="mt-2 sm:justify-between">
          {/* The member link grants nothing on its own. Its label and toast say it is for members, so
              it is not mistaken for a guest link. */}

          <Button variant="default" type="button" data-testid="share-copy-member-link" disabled={!memberUrl} onClick={() => { void copyMemberLink(); }}>
            <Link2 size={14} aria-hidden /> {t("shareAccess.copyMemberLink")}
          </Button>
          <Button variant="primary" type="button" data-testid="share-done" onClick={onClose}>
            {t("shareDialog.done")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
