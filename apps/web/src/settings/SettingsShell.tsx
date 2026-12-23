import { Fragment, useContext, useEffect, useId, useRef, useState, type ComponentType, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { HeaderLeadSlotContext } from "../app/header-lead-slot";
import { SELECTED_ROW } from "../ui/selected-row";
import { NavLink, useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { ArrowLeft, ArrowRightLeft, PanelLeft } from "lucide-react";
import { cn } from "../lib/utils";
import { Badge } from "../ui/Badge";
import { useMediaQuery } from "../app/PageControls";
import { OffCanvasDrawer } from "../ui/OffCanvasDrawer";

export interface SettingsTab {
  key: string;
  label: string;
  to: string;
  icon?: ComponentType<{ size?: number | string; className?: string }>;
  // Shown in the rail but routed to a "coming soon" placeholder.
  soon?: boolean;
  // Exact-match the active state, for an index tab whose path is a prefix of its siblings
  // (/settings/account vs /settings/account/editor).
  end?: boolean;
  // Translated rail section name. A heading is drawn whenever the group changes from the previous
  // visible tab, so tabs of one group must be listed contiguously.
  group?: string;
}

/**
 * Where a console's index route lands: `preferred` if the server lists it in `open`, otherwise the
 * first open tab in rail order, otherwise undefined.
 */
export function landingTab<T extends Pick<SettingsTab, "key">>(tabs: readonly T[], open: readonly string[], preferred?: string): T | undefined {
  const reachable = tabs.filter((tab) => open.includes(tab.key));
  return reachable.find((tab) => tab.key === preferred) ?? reachable[0];
}

/** Splits the rail's tabs into consecutive runs of one group. Ungrouped runs draw no heading. */
function railRuns(tabs: readonly SettingsTab[]): { group: string | undefined; tabs: SettingsTab[] }[] {
  const runs: { group: string | undefined; tabs: SettingsTab[] }[] = [];
  for (const tab of tabs) {
    const last = runs[runs.length - 1];
    if (last && last.group === tab.group) last.tabs.push(tab);
    else runs.push({ group: tab.group, tabs: [tab] });
  }
  return runs;
}

// A link to the sibling console (account settings <-> workspace admin). The caller decides whether
// to offer it. The shell does not query the server.
export interface SettingsCrossLink {
  to: string;
  label: string;
}

// Shared look of the rail title and group headings. Wraps instead of truncating: the title may hold
// a long workspace name and there is no tooltip to reveal a clipped one.
const railLabel = "mb-0.5 break-words px-2 py-1 text-[length:var(--text-xs)] uppercase tracking-[0.04em] text-fg-dim";

const backLink = "mb-2 inline-flex w-fit items-center gap-1.5 rounded px-2 py-1 text-xs text-fg-dim no-underline hover:bg-panel-2 hover:text-foreground";

/**
 * Content column widths: `page` for forms and lists, `wide` for tables. No narrower form width, so the
 * right edge does not jump between tabs.
 */
export const SETTINGS_WIDTHS = {
  page: "max-w-[720px]",
  wide: "max-w-[920px]",
} as const;
export type SettingsWidth = keyof typeof SETTINGS_WIDTHS;

/**
 * A settings pane with its heading, drawn here so every tab matches (preflight strips h1-h6 styles and
 * these panes sit outside `.wks-prose`).
 */
export function SettingsPane({
  width,
  title,
  description,
  icon: Icon,
  testId,
  as: As = "div",
  className,
  children,
}: {
  width: SettingsWidth;
  /** Required so locked and loading states still show which tab is open. */
  title: ReactNode;
  description?: ReactNode;
  icon?: ComponentType<{ size?: number | string; className?: string }>;
  testId?: string;
  as?: "div" | "section";
  className?: string;
  children?: ReactNode;
}) {
  return (
    <As data-settings-pane={width} className={cn(SETTINGS_WIDTHS[width], className)} data-testid={testId}>
      {/* One fixed gap below the header, with or without a description. */}
      <header className="mb-6">
        <h2
          data-settings-heading=""
          className="m-0 flex items-center gap-2 text-[length:var(--text-xl)] font-medium text-foreground"
        >
          {Icon && <Icon size={20} className="flex-none text-fg-dim" />}
          {title}
        </h2>
        {description !== undefined && (
          <p className="mb-0 mt-1 text-[length:var(--text-ui)] text-fg-dim">{description}</p>
        )}
      </header>
      {children}
    </As>
  );
}

// Settings layout: a vertical tab rail plus a content pane. Shared by the admin console, account
// settings and space settings.
export function SettingsShell({
  title,
  tabs,
  backTo = "/",
  crossLink,
  children,
}: {
  /** Where you are, as one line ("Workspace admin · Acme", "Account settings"). Also the rail's
   *  accessible name and the mobile bar's caption. */
  title: string;
  tabs: SettingsTab[];
  backTo?: string;
  /** The sibling console, when the caller may open it. Omitted = no link. */
  crossLink?: SettingsCrossLink;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  // Below md the rail becomes an off-canvas drawer, like AppShell's page-tree sidebar.
  const isMobile = useMediaQuery("(max-width: 767px)");
  const [navOpen, setNavOpen] = useState(false);
  const location = useLocation();
  const drawerRef = useRef<HTMLElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const railId = useId(); // prefixes the group heading ids, so two shells on one page cannot collide
  const headerSlot = useContext(HeaderLeadSlotContext);
  const inHeader = isMobile && headerSlot !== null;
  useEffect(() => { setNavOpen(false); }, [location.pathname]);
  useEffect(() => { if (!isMobile) setNavOpen(false); }, [isMobile]);
  useEffect(() => {
    if (!navOpen) return;
    drawerRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { setNavOpen(false); toggleRef.current?.focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [navOpen]);

  const navList = (
    <nav className="box-border flex flex-col gap-0.5 overflow-y-auto border-r border-border bg-panel p-3" aria-label={title}>
      <NavLink to={backTo} className={backLink} data-testid="settings-back">
        <ArrowLeft size={14} /> {t("settings.back")}
      </NavLink>
      {/* normal-case: the title holds a user-chosen name, which must not be upper-cased. */}
      <div className={cn(railLabel, "normal-case")} data-testid="settings-rail-title">{title}</div>
      {crossLink && (
        <NavLink to={crossLink.to} className={cn(backLink, "mb-1")} data-testid="settings-cross-link">
          <ArrowRightLeft size={14} /> {crossLink.label}
        </NavLink>
      )}
      {railRuns(tabs).map((run, r) => {
        const links = run.tabs.map((tab) => (
        <NavLink
          key={tab.key}
          to={tab.to}
          end={tab.end}
          className={({ isActive }) => cn(
            "flex items-center gap-2 rounded-md px-2 py-[7px] text-[length:var(--text-ui)] text-foreground no-underline hover:bg-panel-2",
            isActive && SELECTED_ROW,
          )}
          data-testid={`settings-tab-${tab.key}`}
        >
          {tab.icon && <tab.icon size={16} className="flex-none text-fg-dim" />}
          <span className="flex-1">{tab.label}</span>
          {tab.soon && <Badge>{t("settings.soon")}</Badge>}
        </NavLink>
        ));
        if (run.group === undefined) return <Fragment key={`run-${r}`}>{links}</Fragment>;
        // A labelled group, so screen readers announce the heading as the group's name.
        const headingId = `${railId}-group-${r}`;
        return (
          <div key={`run-${r}`} role="group" aria-labelledby={headingId} className="flex flex-col gap-0.5" data-testid="settings-rail-section">
            <div id={headingId} className={cn(railLabel, r > 0 && "mt-3")} data-testid="settings-rail-group">{run.group}</div>
            {links}
          </div>
        );
      })}
    </nav>
  );

  const navLead = (
    <>
      <button
        ref={toggleRef}
        type="button"
        className="touch-hit flex rounded p-1 text-fg-dim transition-colors hover:bg-panel-2 hover:text-foreground"
        aria-label={t("settings.openNav")}
        data-testid="settings-nav-toggle"
        onClick={() => setNavOpen(true)}
      >
        <PanelLeft size={16} />
      </button>
      <span className="min-w-0 truncate text-[length:var(--text-ui)] font-medium text-foreground">{title}</span>
    </>
  );

  return (
    // Mobile rows are explicit: implicit auto rows in an `h-full` grid share leftover height and would
    // stretch the mobile bar.
    <div className={cn("grid h-full min-h-0 w-full", isMobile ? (inHeader ? "grid-cols-1 grid-rows-[minmax(0,1fr)]" : "grid-cols-1 grid-rows-[auto_minmax(0,1fr)]") : "grid-cols-[var(--rail-w)_1fr]")} data-testid="settings-shell" data-mobile-nav={isMobile ? "true" : "false"}>
      {isMobile ? (
        <>
          {/* The drawer toggle and title go into AppShell's header slot, avoiding a second top bar.
              Outside AppShell they get a slim bar of their own. */}
          {inHeader ? createPortal(navLead, headerSlot) : (
            <div className="col-span-full box-border flex h-[var(--header-h)] items-center gap-2 border-b border-border bg-panel px-3" data-testid="settings-mobile-bar">
              {navLead}
            </div>
          )}
          {/* The drawer stays mounted through its exit animation, so `navOpen` alone drives it. */}
          <OffCanvasDrawer
            ref={drawerRef}
            open={navOpen}
            onScrimClick={() => { setNavOpen(false); toggleRef.current?.focus(); }}
            scrimTestId="settings-nav-scrim"
            drawerTestId="settings-mobile-nav"
            widthClassName="w-[var(--drawer-w)]" // --drawer-w already caps itself at 85vw (tokens.css)
          >
            {navList}
          </OffCanvasDrawer>
        </>
      ) : navList}
      {/* Content padding is set here for every tab, so no tab has to remember it. */}
      <section className={cn("min-h-0 min-w-0 overflow-y-auto overflow-x-hidden", isMobile ? "p-6" : "px-10 py-8")} data-testid="settings-content">{children}</section>
    </div>
  );
}

// Shown when a screen is reached without access. A 404 does not reveal that the resource exists;
// a 403 does.
export function SettingsDenied({ kind, backTo = "/" }: { kind: "forbidden" | "notFound"; backTo?: string }) {
  const { t } = useTranslation();
  return (
    <SettingsPane
      width="page"
      className="text-fg-dim"
      testId={kind === "forbidden" ? "settings-forbidden" : "settings-notfound"}
      title={t(kind === "forbidden" ? "settings.forbiddenTitle" : "settings.notFoundTitle")}
      description={t(kind === "forbidden" ? "settings.forbiddenBody" : "settings.notFoundBody")}
    >
      <NavLink to={backTo} className={backLink}><ArrowLeft size={14} /> {t("settings.back")}</NavLink>
    </SettingsPane>
  );
}

export function SettingsPlaceholder({ label }: { label: string }) {
  const { t } = useTranslation();
  return (
    <SettingsPane width="page" className="text-fg-dim" testId="settings-placeholder" title={label} description={t("settings.placeholder")} />
  );
}
