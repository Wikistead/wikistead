// The workspace name block. It becomes a switcher only when the account has two or more workspaces
// (otherwise the list route returns 404). Choosing one goes to that workspace's sign-in URL, built
// by the server and validated here.
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { ChevronsUpDown } from "lucide-react";
import { apiFetch, assetUrl } from "../data/apiClient";
import { useBranding } from "../data/queries";
import { useSession } from "../session/SessionProvider";
import { LoadFailed } from "../ui/LoadFailed";
import { cn } from "../lib/utils";
import { initialOf, orderWorkspaces, workspaceAvatarColor, parseWorkspaceList, readRecentWorkspaces, recordWorkspaceVisit, type WorkspaceEntry } from "./workspace-switcher";

export const ACCOUNT_WORKSPACES_KEY = ["account-workspaces"] as const;

/**
 * A workspace's logo, or a generated avatar (initial on a colour derived from the address, as on the
 * account pages) when there is none or it fails to load.
 */
export function WorkspaceAvatar({ name, seed, logoUrl, size }: { name: string; seed: string; logoUrl: string | null; size: number }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [logoUrl]);
  const box = { width: size, height: size };
  if (logoUrl && !failed) {
    return <img src={logoUrl} alt="" style={box} className="flex-none rounded-sm object-contain" referrerPolicy="no-referrer" onError={() => setFailed(true)} data-testid="workspace-logo" />;
  }
  return (
    <span style={{ ...box, backgroundColor: workspaceAvatarColor(seed) }} aria-hidden="true" data-testid="workspace-initial"
      className="flex flex-none items-center justify-center rounded-sm text-[11px] font-semibold text-white">
      {/* text-box-trim centres the capital. It needs the wrapper, since it skips the flex container's anonymous text. */}

      <span className="[text-box:trim-both_cap_alphabetic]">{initialOf(name)}</span>
    </span>
  );
}

/** The navigation away, behind a hook so the component test can observe it. */
export const workspaceNavigation = { assign: (url: string) => window.location.assign(url) };

export function WorkspaceSwitcher() {
  const { t } = useTranslation();
  const { token } = useSession();
  const branding = useBranding();
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const list = useQuery({
    queryKey: ACCOUNT_WORKSPACES_KEY,
    queryFn: async () => parseWorkspaceList(await apiFetch("/account/workspaces", token)),
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
  const entries = list.data ?? [];
  const current = entries.find((w) => w.current) ?? null;
  const available = entries.length >= 2;

  useEffect(() => { if (current) recordWorkspaceVisit(current.slug); }, [current?.slug]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open]);

  const name = branding.data?.displayName || current?.name || (typeof window !== "undefined" ? window.location.hostname.split(".")[0] : "") || "";
  const ownLogo = branding.data?.logoUrl ? assetUrl(branding.data.logoUrl) : null;
  // The colour seed is the workspace address, as on the account pages. Before the list loads, the
  // host's first label is that address when workspaces use subdomains.
  const ownSeed = current?.slug ?? (typeof window !== "undefined" ? window.location.hostname.split(".")[0] ?? "" : "");
  const face = (
    <>
      <WorkspaceAvatar name={name} seed={ownSeed} logoUrl={ownLogo} size={20} />
      <span className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap" data-testid="workspace-name">{name}</span>
    </>
  );

  if (!available) {
    return <div className="flex min-w-0 items-center gap-2 px-1 py-0.5 font-semibold text-foreground" data-testid="workspace-block">{face}</div>;
  }

  const go = (w: WorkspaceEntry) => {
    setOpen(false);
    if (w.current) return;
    recordWorkspaceVisit(w.slug);
    workspaceNavigation.assign(w.switchUrl);
  };

  return (
    <div className="relative min-w-0 flex-1" ref={boxRef} data-testid="workspace-block">
      <button
        type="button"
        data-testid="workspace-switcher"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t("sidebar.switchWorkspace")}
        onClick={() => { if (!open) void list.refetch(); setOpen((o) => !o); }}
        className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-sm px-1 py-0.5 font-semibold text-foreground transition-colors duration-[120ms] hover:bg-panel-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {face}
        <ChevronsUpDown size={14} className="ml-auto flex-none" />
      </button>
      {open && (
        <div role="menu" data-testid="workspace-menu"
          className="absolute left-0 top-full z-50 mt-1 w-64 max-w-[calc(var(--sidebar-w,var(--rail-w))-0.75rem)] rounded-md border border-border bg-popover py-1 text-popover-foreground shadow-md origin-top-left animate-in fade-in-0 zoom-in-95 slide-in-from-top-2">
          {list.isError ? (
            <div className="px-3 py-2"><LoadFailed testId="workspace-menu-failed" variant="inline" onRetry={() => { void list.refetch(); }} /></div>
          ) : (
            orderWorkspaces(entries, readRecentWorkspaces()).map((w) => {
              const label = w.name?.trim() || w.slug;
              return (
                <button key={w.slug} type="button" role="menuitem" data-testid="workspace-option" data-slug={w.slug}
                  aria-current={w.current ? "true" : undefined} onClick={() => go(w)}
                  className={cn("flex w-full min-w-0 cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-sm outline-none hover:bg-panel-2 focus-visible:bg-panel-2", w.current && "font-semibold")}>
                  <WorkspaceAvatar name={label} seed={w.slug} logoUrl={w.logoUrl} size={18} />
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate">{label}</span>
                    <span className="truncate text-xs text-muted-foreground">{new URL(w.switchUrl).host}</span>
                  </span>
                  <span className="ml-auto flex flex-none items-center gap-1">
                    {w.kind === "guest" && <span className="rounded bg-panel-2 px-1 text-[10px] text-muted-foreground" data-testid="workspace-badge-guest">{t("sidebar.workspaceGuest")}</span>}
                    {w.removalPending && <span className="rounded bg-panel-2 px-1 text-[10px] text-muted-foreground" data-testid="workspace-badge-removal">{t("sidebar.workspaceRemovalPending")}</span>}
                  </span>
                </button>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
