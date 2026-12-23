import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { PanelLeft } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useDocumentTitle } from "./product-name";
import { ThemeToggle } from "./ThemeToggle";
import { LanguageToggle } from "./LanguageToggle";
import { UserMenu } from "./UserMenu";
import { NotificationBell } from "../notifications/NotificationBell";
import { TenantBrand } from "./BrandLockup";
import { ScimPendingBanner } from "./ScimPendingBanner";
import { WorkspaceRemovalBanner } from "./WorkspaceRemovalBanner";
import { useMediaQuery } from "./PageControls";
import { OffCanvasDrawer } from "../ui/OffCanvasDrawer";
import { HeaderLeadSlotContext } from "./header-lead-slot";
import { useBranding } from "../data/queries";
import { assetUrl } from "../data/apiClient";

/** The skip link's target. */
const MAIN_ID = "main-content";

// App skeleton (header, sidebar, main) for member, guest and public routes. `sidebar` and `search` are
// member-only, and `onLogout` marks member chrome. The sidebar collapses on desktop (saved) and becomes
// an off-canvas drawer below md (not saved).
export function AppShell({
  children,
  sidebar,
  search,
  onLogout,
  headerExtra,
}: {
  children: ReactNode;
  sidebar?: ReactNode;
  search?: ReactNode;
  onLogout?: () => void;
  headerExtra?: ReactNode; // e.g. the public reader's "Powered by Wikistead" marker
}) {
  const { t } = useTranslation();
  const branding = useBranding();
  useDocumentTitle();
  const isMobile = useMediaQuery("(max-width: 767px)"); // Tailwind `md` cut
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem("wks.sidebarCollapsed") === "1"; } catch { return false; }
  });
  const [drawerOpen, setDrawerOpen] = useState(false);
  const drawerRef = useRef<HTMLElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const location = useLocation();
  const [leadSlot, setLeadSlot] = useState<HTMLDivElement | null>(null); // header-lead-slot.ts
  const toggle = () => {
    if (isMobile) { setDrawerOpen((v) => !v); return; } // not saved
    setCollapsed((v) => {
      const n = !v;
      try { localStorage.setItem("wks.sidebarCollapsed", n ? "1" : "0"); } catch { /* no storage */ }
      return n;
    });
  };

  // Drawer: closes on navigation, on leaving the mobile breakpoint and on Esc. Focus moves into it while
  // open and back to the toggle on close.
  useEffect(() => { setDrawerOpen(false); }, [location.pathname]);
  useEffect(() => { if (!isMobile) setDrawerOpen(false); }, [isMobile]);
  useEffect(() => {
    if (!drawerOpen) return;
    drawerRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { setDrawerOpen(false); toggleRef.current?.focus(); return; }
      // Tab wraps inside the open drawer
      if (e.key === "Tab" && drawerRef.current) {
        const focusables = drawerRef.current.querySelectorAll<HTMLElement>(
          "a[href], button:not([disabled]), input, select, textarea, [tabindex]:not([tabindex='-1'])",
        );
        if (focusables.length === 0) return;
        const first = focusables[0]!, last = focusables[focusables.length - 1]!;
        const active = document.activeElement as HTMLElement | null;
        if (!drawerRef.current.contains(active)) { e.preventDefault(); first.focus(); }
        else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
        else if (e.shiftKey && active === first) { e.preventDefault(); last.focus(); }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [drawerOpen]);

  return (
    <div
      // Zero-width sidebar column when collapsed, absent (settings) or below md (drawer instead).
      data-collapsed={!sidebar || collapsed || isMobile ? "true" : "false"}
      className="grid h-full grid-cols-[var(--sidebar-w)_1fr] grid-rows-[var(--header-h)_1fr] [grid-template-areas:'header_header''sidebar_main'] transition-[grid-template-columns] duration-[240ms] ease-[cubic-bezier(0.2,0,0,1)] data-[collapsed=true]:grid-cols-[0px_1fr]"
    >
      {/* Skip link: first Tab stop, visible only when focused. `fixed` so it takes no grid cell. */}
      <a
        href={`#${MAIN_ID}`}
        className="fixed left-2 top-2 z-[1000] -translate-y-[400%] rounded-md bg-panel px-3 py-2 text-sm font-medium text-foreground shadow-md outline-none ring-2 ring-ring focus:translate-y-0"
        data-testid="skip-to-content"
        onClick={(e) => {
          // The hash alone would add a history entry the router did not make, so move focus instead.
          e.preventDefault();
          const main = document.getElementById(MAIN_ID);
          main?.focus();
          main?.scrollIntoView?.({ block: "start" });
        }}
      >
        {t("nav.skipToContent")}
      </a>
      {/* On a phone, the brand is hidden when a screen fills the lead slot (e.g. settings). */}
      <header className="box-border flex h-[var(--header-h)] min-h-0 items-center gap-2 border-b border-border bg-panel pt-[env(safe-area-inset-top)] pr-[max(1rem,env(safe-area-inset-right))] pl-[max(1rem,env(safe-area-inset-left))] [grid-area:header] max-md:[&:has([data-header-lead]:not(:empty))_[data-header-brand]]:hidden">
          {/* No toggle without a sidebar, since a dead icon would look like a broken control. */}
        {sidebar && (
          <button ref={toggleRef} type="button" className="touch-hit flex rounded p-1 text-fg-dim transition-colors hover:bg-panel-2 hover:text-foreground" aria-label={t("nav.toggleSidebar")} aria-pressed={isMobile ? drawerOpen : !collapsed} data-testid="sidebar-toggle" onClick={toggle}>
            <PanelLeft size={16} />
          </button>
        )}
        {/* Brand. Links home in member chrome (onLogout, which settings also has), static otherwise. */}
        {(() => {
          // Same TenantBrand as the sign-in card. The header shows the product (or a custom logo), and the
          // workspace name is shown in the sidebar.
          const brand = <TenantBrand logoUrl={branding.data?.logoUrl} productName={branding.data?.productName} size="header" productOnly />;
          return onLogout ? (
            <Link to="/" className="flex items-center rounded outline-none hover:opacity-80 focus-visible:ring-2 focus-visible:ring-ring" aria-label={t("nav.home")} data-testid="brand-home" data-header-brand="">{brand}</Link>
          ) : <span className="contents" data-header-brand="">{brand}</span>;
        })()}
        <div ref={setLeadSlot} data-header-lead="" data-testid="header-lead" className="flex min-w-0 items-center gap-2 empty:hidden" />
        <div className="flex-1" />
        {search && <div className="flex justify-end">{search}</div>}
        {/* Members find language and theme in the account menu, and other shells show the toggles. */}
        {!onLogout && (
          <div className="flex items-center gap-2">
            <LanguageToggle />
            <ThemeToggle />
          </div>
        )}
          {/* Members only. The moderator review queue is a row inside the bell. */}
        {onLogout && <NotificationBell />}
        {onLogout && <UserMenu onLogout={onLogout} />}
      </header>
      {/* Docked sidebar on desktop only. Below md the drawer replaces it. */}
      {sidebar && !isMobile && <aside className="box-border min-w-0 overflow-hidden border-r border-border bg-panel [grid-area:sidebar]">{sidebar}</aside>}
      {/* Stays mounted through its exit animation, driven by `drawerOpen` alone. */}
      {sidebar && isMobile && (
        <OffCanvasDrawer
          ref={drawerRef}
          open={drawerOpen}
          onScrimClick={() => { setDrawerOpen(false); toggleRef.current?.focus(); }}
          scrimTestId="drawer-scrim"
          drawerTestId="mobile-drawer"
          widthClassName="w-[var(--drawer-w)]" // capped at 85vw in tokens.css
          // Focused programmatically on open, so it still needs a focus ring.
          className="focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          {sidebar}
        </OffCanvasDrawer>
      )}
      {/* Banners get their own rows in main's flex column, and the page content shrinks by their height. */}
      <main id={MAIN_ID} tabIndex={-1} className="flex min-h-0 min-w-0 flex-col outline-none [grid-area:main]">
        {onLogout && <WorkspaceRemovalBanner />}
        {onLogout && <ScimPendingBanner />}
        <div className="min-h-0 min-w-0 flex-1 overflow-hidden"><HeaderLeadSlotContext.Provider value={leadSlot}>{children}</HeaderLeadSlotContext.Provider></div>
      </main>
    </div>
  );
}
