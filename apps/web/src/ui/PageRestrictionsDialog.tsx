import { useState } from "react";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import { LoadFailed } from "./LoadFailed";
import { usePageRestrictions, useRestrict, useUnrestrict, usePageMemberCandidates } from "../data/queries";
import { MemberSearchInput } from "./MemberSearchInput";
import { notify } from "./toast";
import { Button, IconButton } from "./Button";
import { memberLabel } from "./principal-label";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "../components/ui/dialog";
// problemToast reports why an action failed.
import { problemToast } from "../data/problem-message";
import { ACTION_ICONS } from "../components/ui/action-icons";

// A group the server did not name: the raw id followed by the word "group". Prefer the server's
// `groupName` when a payload carries one (the FGA id is a tenant-salted hash).
const groupPrincipalLabel = (principal: string, groupWord: string) =>
  `${principal.replace(/^group:/, "").replace(/#member$/, "")} (${groupWord})`;

// Restrict a person from this page: they cannot open it even as a space member (it returns 404 for
// them). The restriction overrides every grant. A separate dialog in the page's ⋯ menu and no part
// of sharing. The server re-checks `canManage` on every call.
export function PageRestrictionsPanel({ pageId, open }: { pageId: string; open: boolean }) {
  const { t } = useTranslation();
  const { data: restrictions, isLoading, isError, refetch } = usePageRestrictions(pageId, open);
  const restrict = useRestrict(pageId);
  const unrestrict = useUnrestrict(pageId);
  const [sub, setSub] = useState("");
  const [picked, setPicked] = useState<{ grantee: string; label: string } | null>(null);
  const candidates = usePageMemberCandidates(open && !picked ? pageId : null, sub);

  const add = () => {
    // Use the chosen candidate, never the raw text: a typed sub would create a restriction for nobody.
    // The server rejects those too (assertGranteeIsMember).
    const principal = picked?.grantee ?? null;
    if (!principal) return;
    restrict.mutate({ principal }, {
      onSuccess: () => { notify.success(t("toast.saved")); setSub(""); setPicked(null); },
      onError: problemToast(t),
    });
  };

  return (
    <div data-testid="restrict-section">
      <div className="flex items-center gap-2">
        {/* restrict is user-only by design: group and share_link restrictees are out of scope. */}
        <MemberSearchInput
          query={sub}
          onQueryChange={setSub}
          picked={picked}
          onPick={(c) => setPicked(c ? { grantee: `user:${c.sub}`, label: memberLabel(c.sub, c.displayName, t("spaceMembers.unknownMember")) } : null)}
          candidates={candidates.data ?? []}
          placeholder={t("common.memberSearch")}
          ariaLabel={t("pageAccess.restrictTitle")}
          inputTestId="restrict-sub"
          listTestId="restrict-candidates"
          itemTestId="restrict-candidate"
          unknownMemberLabel={t("spaceMembers.unknownMember")}
        />
        <Button variant="default" size="sm" data-testid="restrict-add" disabled={restrict.isPending} onClick={add}><ACTION_ICONS.add size={14} aria-hidden /> {t("permissions.restrictAdd")}</Button>
      </div>
      {candidates.isError && (
        <p className="mt-1 text-xs text-fg-dim" data-testid="restrict-candidates-failed">{t("adminAuth.memberSearchFailed")}</p>
      )}
      <div className="mt-3 flex flex-col gap-2" data-testid="restrict-list">
        {/* A failed fetch must not read as "nobody is restricted". */}
        {isLoading
          ? <p className="m-0 text-xs text-fg-dim" data-testid="restrict-loading">{t("common.loading")}</p>
          : isError
            ? <LoadFailed testId="restrict-failed" onRetry={() => { void refetch(); }} />
            : (restrictions ?? []).length === 0
              ? <p className="m-0 text-xs text-fg-dim" data-testid="restrict-empty">{t("pageAccess.restrictEmpty")}</p>
              : (restrictions ?? []).map((r) => (
                <div key={r.principal} className="flex items-center gap-2" data-testid="restrict-item">
                  {/* Same person label as the other lists. */}

                  <span className="min-w-0 flex-1 truncate text-sm text-foreground">{r.principal.startsWith("group:")
                    ? groupPrincipalLabel(r.principal, t("permissions.group"))
                    : memberLabel(r.principal, r.displayName, t("spaceMembers.unknownMember"))}</span>
                  <IconButton aria-label={t("permissions.unrestrict")} data-tip={t("permissions.unrestrict")} data-testid="restrict-remove" onClick={() => unrestrict.mutate({ principal: r.principal }, {
                    onSuccess: () => notify.success(t("toast.saved")),
                    onError: problemToast(t),
                  })}><X size={14} /></IconButton>
                </div>
              ))}
      </div>
    </div>
  );
}

export function PageRestrictionsDialog({ pageId, onClose }: { pageId: string | null; onClose: () => void }) {
  const { t } = useTranslation();
  const open = pageId !== null;
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent data-testid="page-restrictions-dialog" className="sm:max-w-[520px]"
        onOpenAutoFocus={(e) => { e.preventDefault(); (e.target as HTMLElement | null)?.focus?.(); }}>
        <DialogHeader>
          <DialogTitle>{t("pageAccess.restrictTitle")}</DialogTitle>
          <DialogDescription>{t("pageAccess.restrictBody")}</DialogDescription>
        </DialogHeader>
        {pageId && <PageRestrictionsPanel pageId={pageId} open={open} />}
        <DialogFooter className="mt-2">
          <Button variant="primary" data-testid="page-restrictions-done" onClick={onClose}>{t("shareDialog.done")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
