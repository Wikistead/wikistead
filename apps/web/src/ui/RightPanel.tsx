import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import { useEscClose } from "./useEscClose";

// The shared right-sidebar shell for Comments / History / Attachments: width (--panel-w), background,
// border, slide-in, header (title, actions, close) and Esc-to-close. Panels supply only title, actions
// and body, and routes.tsx keeps one panel open at a time.
//
// Below md it is a full-width sheet, from md to lg an overlay (docked, the editor would be about 170px
// wide), from lg docked. The open state persists only where it docks (right-panel-dock.ts).
const SHELL =
  "wks-slide-right flex min-h-0 flex-col gap-3 overflow-y-auto border-border bg-panel p-3 " +
  "fixed inset-x-0 bottom-0 top-[var(--header-h)] z-40 w-full border-t pb-[max(0.75rem,env(safe-area-inset-bottom))] " +
  "md:absolute md:inset-y-0 md:left-auto md:right-0 md:top-0 md:z-30 md:w-[var(--panel-w)] md:max-w-full md:border-l md:border-t-0 md:shadow-xl " +
  "lg:static lg:inset-auto lg:z-auto lg:flex-none lg:shadow-none";
const CLOSE_BTN =
  "inline-flex flex-none items-center justify-center rounded-md p-1 text-fg-dim hover:bg-panel-2 hover:text-foreground";

export function RightPanel({
  testId, title, onClose, headerActions, children,
}: {
  testId: string; // e.g. "comments-panel". The close button derives "<name>-close"
  title: ReactNode;
  onClose: () => void;
  headerActions?: ReactNode; // controls shown to the LEFT of the close button (e.g. the comments tabs)
  children: ReactNode;
}) {
  const { t } = useTranslation();
  useEscClose(onClose);
  const closeTestId = `${testId.replace(/-panel$/, "")}-close`;
  return (
    <aside className={SHELL} data-testid={testId}>
      <header className="flex items-center justify-between gap-2">
        <span className="min-w-0 truncate text-[length:var(--text-ui)] font-semibold">{title}</span>
        <div className="inline-flex flex-none items-center gap-2">
          {headerActions}
          <button type="button" className={CLOSE_BTN} data-testid={closeTestId} aria-label={t("common.close")} onClick={onClose}>
            <X size={16} aria-hidden />
          </button>
        </div>
      </header>
      {children}
    </aside>
  );
}
