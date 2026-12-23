import { forwardRef, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link, useLocation } from "react-router-dom";
import { FileStack, History, Trash2 } from "lucide-react";
import { cn } from "../lib/utils";
import { TrashPopover } from "./TrashPopover";

// Same 28px row as the Home entry and pinned rows.
const ROW = "flex h-7 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-left text-fg-dim outline-none transition-colors duration-[120ms] hover:bg-panel-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring";
const ACTIVE = "bg-[color-mix(in_srgb,var(--accent)_12%,var(--panel-3))] font-medium text-foreground";

function Label({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <>
      <span className="flex flex-none text-fg-dim">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{children}</span>
    </>
  );
}

// A button the Radix popover trigger can own (asChild forwards its ref and aria props).
const TrashButton = forwardRef<HTMLButtonElement, ComponentPropsWithoutRef<"button">>(function TrashButton(props, ref) {
  const { t } = useTranslation();
  return (
    <button ref={ref} type="button" className={ROW} data-testid="sidebar-footer-trash" {...props}>
      <Label icon={<Trash2 size={14} />}>{t("sidebar.footerTrash")}</Label>
    </button>
  );
});

/** The rail's footer: Recent changes, Templates, and Trash for members who can trash pages. */
export function SidebarFooter({ spaceId, showTrash, trashTabHref }: {
  spaceId: string;
  showTrash: boolean;
  trashTabHref: string | null;
}) {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  return (
    <nav className="mt-auto flex-none border-t border-border px-1 py-1" aria-label={t("sidebar.footerLabel")} data-testid="sidebar-footer">
      <Link to="/changes" className={cn(ROW, pathname === "/changes" && ACTIVE)} aria-current={pathname === "/changes" ? "page" : undefined} data-testid="sidebar-footer-changes">
        <Label icon={<History size={14} />}>{t("sidebar.footerChanges")}</Label>
      </Link>
      <Link to="/templates" className={cn(ROW, pathname === "/templates" && ACTIVE)} aria-current={pathname === "/templates" ? "page" : undefined} data-testid="sidebar-footer-templates">
        <Label icon={<FileStack size={14} />}>{t("sidebar.footerTemplates")}</Label>
      </Link>
      {showTrash && <TrashPopover spaceId={spaceId} trashTabHref={trashTabHref} trigger={<TrashButton />} />}
    </nav>
  );
}
