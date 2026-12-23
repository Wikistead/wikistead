import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router-dom";
import { Search } from "lucide-react";
import { useAccountSettings, usePage } from "../data/queries";
import { useSession } from "../session/SessionProvider";
import { resolveKey, eventMatches } from "../app/keybindings";
import { SearchModal } from "./SearchModal";
import { formatShortcut, isApplePlatform, recentPagesKey, recordRecentPage } from "./commands";

// The header search button (also Cmd/Ctrl-K). Also mounted in the guest shell. Access is enforced
// server-side.
export function SearchBox({ guestToken, onNavigate }: { guestToken?: string; onNavigate?: (pageId: string) => void } = {}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const focusChord = resolveKey("search.focus", useAccountSettings().data?.keybindings); // default Mod-k
  const shortcut = useMemo(() => formatShortcut(focusChord, isApplePlatform()), [focusChord]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // If something already handled the chord (e.g. the editor's slash palette consumes
      // it for nav while open, calling preventDefault), don't also open search.
      if (e.defaultPrevented) return;
      if (eventMatches(e, focusChord)) {
        e.preventDefault();
        setOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [focusChord]);

  return (
    <>
      {/* Below md the trigger is a bare icon. */}
      <button
        type="button"
        data-testid="search-trigger"
        onClick={() => setOpen(true)}
        className="flex items-center gap-2 rounded-md p-1.5 text-fg-dim hover:bg-panel-2 md:w-full md:max-w-xs md:border md:border-input md:bg-transparent md:px-3 md:py-1.5 md:text-sm"
      >
        <Search size={16} className="shrink-0 md:hidden" />
        <Search size={14} className="hidden shrink-0 md:block" />
        <span className="hidden min-w-0 flex-1 truncate text-left md:inline">{t("search.placeholder")}</span>
        {shortcut && (
          <kbd className="hidden shrink-0 rounded border border-border px-1 font-sans text-[length:var(--text-xs)] text-fg-dim md:inline" data-testid="search-shortcut">
            {shortcut}
          </kbd>
        )}
      </button>
      <SearchModal open={open} onOpenChange={setOpen} guestToken={guestToken} onNavigate={onNavigate} />
      {/* A guest has no member page route and no per-user history to keep. */}
      {!guestToken && <RecentPageRecorder />}
    </>
  );
}

// Records page visits for the palette's "recently opened" list from the page route's existing
// ["page", id] query, so only pages the server returned are recorded.
function RecentPageRecorder() {
  const { pathname } = useLocation();
  const { tenantId, sub } = useSession();
  const pageId = /^\/p\/([^/]+)/.exec(pathname)?.[1] ?? "";
  const pageQ = usePage(pageId);
  const id = pageQ.isError ? undefined : pageQ.data?.id;
  useEffect(() => {
    if (!sub || !id || id !== pageId) return;
    recordRecentPage(recentPagesKey(tenantId, sub), id); // the id only (see commands.ts)
  }, [sub, tenantId, id, pageId]);
  return null;
}
