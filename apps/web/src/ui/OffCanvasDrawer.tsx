import { forwardRef, type ReactNode } from "react";
import { cn } from "../lib/utils";
import { useDrawerPresence } from "./use-drawer-presence";

/**
 * The off-canvas drawer used by AppShell's page-tree sidebar and SettingsShell's mobile nav.
 *
 * Animated like `DialogContent`: `data-state` drives tw-animate-css's fade (scrim) and slide (panel).
 * With no Radix root here, `useDrawerPresence` keeps the exit mounted, as `use-hint-presence.ts` does.
 * Reduced motion needs no branch: tokens.css shortens all animations globally.
 *
 * The ref forwards to the `<aside>` (tabIndex -1). Callers focus it on open and restore focus on close.
 */
export const OffCanvasDrawer = forwardRef<
  HTMLElement,
  {
    open: boolean;
    onScrimClick: () => void;
    scrimTestId: string;
    drawerTestId: string;
    /** e.g. "w-[260px] max-w-[85vw]". */
    widthClassName: string;
    /** Extra classes appended to the `<aside>` (e.g. a focus-visible ring one caller adds). */
    className?: string;
    children: ReactNode;
  }
>(function OffCanvasDrawer({ open, onScrimClick, scrimTestId, drawerTestId, widthClassName, className, children }, ref) {
  const presence = useDrawerPresence(open);
  if (!presence.present) return null;
  return (
    <>
      <div
        className="fixed inset-0 z-40 bg-black/40 duration-[var(--dur-slow)] data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0"
        data-state={presence.state}
        data-testid={scrimTestId}
        onClick={onScrimClick}
      />
      <aside
        ref={ref}
        tabIndex={-1}
        data-testid={drawerTestId}
        data-state={presence.state}
        className={cn(
          "fixed inset-y-0 left-0 z-50 overflow-y-auto pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] border-r border-border bg-panel shadow-xl outline-none",
          "duration-[var(--dur-slow)] data-[state=open]:animate-in data-[state=open]:slide-in-from-left data-[state=closed]:animate-out data-[state=closed]:slide-out-to-left",
          widthClassName,
          className,
        )}
      >
        {children}
      </aside>
    </>
  );
});
