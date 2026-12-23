import { useTranslation } from "react-i18next";
import { ChevronDown, FilePlus } from "lucide-react";
import { cn } from "../lib/utils";

// The new-page control shared by the member sidebar and the edit share-link sidebar. Only the server
// create differs (draft vs. create-and-publish), and templates are member-only.
export function NewPageButton({ onClick, disabled }: { onClick: () => void; disabled?: boolean }) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      className="flex cursor-pointer rounded-sm p-1 text-fg-dim transition-colors duration-[120ms] hover:bg-panel-2 hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
      data-tip={t("sidebar.newPage")}
      aria-label={t("sidebar.newPage")}
      data-testid="new-page"
      disabled={disabled}
      onClick={onClick}
    >
      <FilePlus size={15} />
    </button>
  );
}

const HALF = "flex cursor-pointer items-center text-fg-dim outline-none transition-colors duration-[120ms] hover:bg-panel-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";

/** The member split button: new blank page, plus a chevron for the template picker. */
export function NewPageSplitButton({ onNew, onFromTemplate }: { onNew: () => void; onFromTemplate: () => void }) {
  const { t } = useTranslation();
  return (
    <div role="group" aria-label={t("sidebar.newPage")} className="flex h-7 flex-none items-stretch overflow-hidden rounded-md border border-border" data-testid="new-page-split">
      <button
        type="button"
        className={cn(HALF, "px-1.5")}
        data-tip={t("sidebar.newPage")}
        aria-label={t("sidebar.newPage")}
        data-testid="new-page"
        onClick={onNew}
      >
        <FilePlus size={15} />
      </button>
      <span aria-hidden className="w-px flex-none bg-border" data-testid="new-page-split-divider" />
      <button
        type="button"
        className={cn(HALF, "px-0.5")}
        data-tip={t("sidebar.newFromTemplate")}
        aria-label={t("sidebar.newFromTemplate")}
        aria-haspopup="dialog"
        data-testid="new-page-from-template"
        onClick={onFromTemplate}
      >
        <ChevronDown size={14} />
      </button>
    </div>
  );
}
