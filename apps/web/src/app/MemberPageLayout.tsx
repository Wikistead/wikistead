import type { ComponentType, ReactNode } from "react";
import { AppShell } from "./AppShell";
import { Sidebar } from "../sidebar/Sidebar";
import { SearchBox } from "../search/SearchBox";
import { useSession } from "../session/SessionProvider";

/**
 * The full member shell (sidebar, search, account menu) around list pages: templates, recent changes and
 * the watch list. The body is `--page-w` wide with the settings-pane heading style, and scrolls on its
 * own since AppShell's main slot clips.
 */
export function MemberPageLayout({
  title,
  icon: Icon,
  actions,
  testId,
  children,
}: {
  title: ReactNode;
  icon?: ComponentType<{ size?: number | string; className?: string }>;
  /** Controls on the heading's right edge (e.g. a filter toggle). */
  actions?: ReactNode;
  testId: string;
  children: ReactNode;
}) {
  const { logout } = useSession();
  return (
    <AppShell sidebar={<Sidebar />} search={<SearchBox />} onLogout={logout}>
      <div className="h-full overflow-y-auto" data-member-page-scroller="">
        <div className="mx-auto box-border w-full max-w-[var(--page-w)] px-6 pb-8 pt-8 text-[length:var(--text-ui)]" data-testid={testId}>
          <header className="mb-6 flex items-center justify-between gap-2">
            <h1 data-member-page-heading="" className="m-0 flex min-w-0 items-center gap-2 text-[length:var(--text-xl)] font-medium text-foreground">
              {Icon && <Icon size={20} className="flex-none text-fg-dim" />}
              {title}
            </h1>
            {actions}
          </header>
          {children}
        </div>
      </div>
    </AppShell>
  );
}
