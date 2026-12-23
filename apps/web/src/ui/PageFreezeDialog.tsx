import { useTranslation } from "react-i18next";
import { usePage, useSetFrozen } from "../data/queries";
import { notify } from "./toast";
import { Button } from "./Button";
import { RadioGroup } from "./RadioGroup";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "../components/ui/dialog";
// problemToast reports why an action failed.
import { problemToast } from "../data/problem-message";

// Freeze (staged edit lock): off / guests only / everyone without full access. People with full access
// can always edit, and viewers can still comment. The level comes from the page payload, and the server
// enforces it (manage-gated, and the FGA model blocks every edit path). Reversible, so no confirm.
// It lives in the page's ⋯ menu, since it concerns editing and leaves page access alone.
export function PageFreezePanel({ pageId }: { pageId: string }) {
  const { t } = useTranslation();
  const { data: page, isError: pageError, refetch: refetchPage } = usePage(pageId);
  const frozen = page?.frozen ?? null;
  const setFrozen = useSetFrozen(pageId);
  const applyFreeze = (level: "full" | "guests" | null) => setFrozen.mutate(level, {
    onSuccess: () => notify.success(t("toast.saved")),
    onError: problemToast(t),
  });
  return (
    <div data-testid="freeze-row">
      {/* `frozen` comes from the page payload. A failed page read must not leave this enabled at "off". */}

      <RadioGroup
        variant="segmented"
        value={frozen === "full" ? "full" : frozen === "guests" ? "guests" : "off"}
        onChange={(v) => applyFreeze(v === "off" ? null : (v as "guests" | "full"))}
        ariaLabel={t("permissions.freezeTitle")}
        testId="freeze"
        disabled={setFrozen.isPending || pageError || !page}
        options={(["off", "guests", "full"] as const).map((key) => ({
          value: key,
          label: t(`permissions.freeze${key === "off" ? "Off" : key === "guests" ? "Guests" : "Full"}`),
        }))}
      />
      <p className="mb-0 mt-2 text-xs text-fg-dim" data-testid="freeze-hint">
        {frozen === "full" ? t("permissions.freezeFullHint")
          : frozen === "guests" ? t("permissions.freezeGuestsHint")
          : t("permissions.freezeHint")}
      </p>
      {pageError && (
        <p className="mt-1.5 text-xs text-fg-dim" data-testid="freeze-failed">
          {t("common.loadFailed")}{" "}
          <button type="button" className="cursor-pointer text-[var(--accent)]" onClick={() => { void refetchPage(); }} data-testid="freeze-retry">{t("common.loadRetry")}</button>
        </p>
      )}
    </div>
  );
}

export function PageFreezeDialog({ pageId, onClose }: { pageId: string | null; onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <Dialog open={pageId !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent data-testid="page-freeze-dialog" className="sm:max-w-[480px]"
        onOpenAutoFocus={(e) => { e.preventDefault(); (e.target as HTMLElement | null)?.focus?.(); }}>
        <DialogHeader>
          <DialogTitle>{t("permissions.freezeTitle")}</DialogTitle>
          <DialogDescription>{t("pageAccess.freezeBody")}</DialogDescription>
        </DialogHeader>
        {pageId && <PageFreezePanel pageId={pageId} />}
        <DialogFooter className="mt-2">
          <Button variant="primary" data-testid="page-freeze-done" onClick={onClose}>{t("shareDialog.done")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
