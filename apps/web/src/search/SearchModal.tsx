import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueries } from "@tanstack/react-query";
import { FileText, FilePlus, FileStack, Activity, Settings, Shield, Keyboard, Sun, Moon, SearchX, type LucideIcon } from "lucide-react";
import { LoadFailed } from "../ui/LoadFailed";
import { useNavigate } from "react-router-dom";
import { useSearch, useResolvedSpaces, useResolvedSpaceState, usePage, usePublished, useGuestPublished, useAdminSurfaces, useCreatePage, type PageMeta as PageMetaDto } from "../data/queries";
import { apiFetch, ApiError } from "../data/apiClient";
import { useSession } from "../session/SessionProvider";
import { useActiveSpace } from "../app/ActiveSpace";
import { useTheme } from "../app/ThemeProvider";
import { TemplatePickerDialog } from "../sidebar/TemplatePickerDialog";
import { notify } from "../ui/toast";
import { useDebouncedValue } from "./useDebouncedValue";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { Command, CommandInput, CommandList, CommandItem, CommandEmpty, CommandGroup } from "../components/ui/command";
import {
  availableCommands, filterCommands, parsePaletteQuery, readRecentPages, forgetRecentPage, recentPagesKey,
  COMMAND_ROUTES, type CommandId, type PaletteCommand, type PaletteQuery,
} from "./commands";
import { PageMeta } from "../app/PageMeta";
import { SpaceIcon } from "../ui/SpaceIcon";
import { PublishedBodyPreview } from "./PublishedBodyPreview";
import { PanelRowsSkeleton, ProseSkeleton, useDelayedFlag } from "../ui/Skeleton";
import { problemToast } from "../data/problem-message";

// Search modal: results on the left, a preview of the highlighted hit on the right (>=1100px).
// Authorization:
// - `shouldFilter={false}`: the list is exactly the server's result set (tenant token, then an
//   OpenFGA view check).
// - The preview re-fetches through view-gated routes (404 on deny), never from search index data, and
//   never uses dangerouslySetInnerHTML.
// - The draft badge uses the view-gated `published` flag, because isPagePublic is manage-gated.
//
// Guests reuse the modal: `guestToken` routes search and preview through the share-link token and
// `onNavigate` keeps navigation inside `/share/…`. Drafts never reach their results.
//
// Members also get a palette (recent pages on an empty query, commands after `>`). Recent pages are
// stored as ids only, and each is re-fetched before it renders. Commands are checked server-side.
const WIDE_QUERY = "(min-width: 1100px)";
// Sized from the viewport, never from content, so the box does not jump as the selection moves.
const WIDE_SIZE = "sm:max-w-[min(80vw,1280px)] h-[min(75dvh,900px)]";
const NARROW_SIZE = "sm:max-w-[720px] h-[min(70dvh,520px)]";
const COARSE_QUERY = "(pointer: coarse)"; // the same touch test the rest of the app uses

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(query).matches);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const m = window.matchMedia(query);
    const on = () => setMatches(m.matches);
    m.addEventListener("change", on);
    setMatches(m.matches);
    return () => m.removeEventListener("change", on);
  }, [query]);
  return matches;
}

// cmdk values for the palette rows, kept apart from search hits (whose value is the raw page id).
const RECENT_PREFIX = "recent:";
const CMD_PREFIX = "cmd:";

export function SearchModal({ open, onOpenChange, guestToken, onNavigate }: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  guestToken?: string;
  onNavigate?: (pageId: string) => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const isGuest = guestToken != null;
  const [input, setInput] = useState("");
  const debounced = useDebouncedValue(input, 250);
  // A guest has no commands, so `>` stays an ordinary search character on the guest surface.
  const query: PaletteQuery = isGuest ? { mode: "search", term: input } : parsePaletteQuery(input);
  const debouncedQuery: PaletteQuery = isGuest ? { mode: "search", term: debounced } : parsePaletteQuery(debounced);
  const searchTerm = debouncedQuery.mode === "search" ? debouncedQuery.term : "";
  const showPalette = !isGuest && (query.mode === "commands" || query.term.trim() === "");
  const { data: hits, isFetching, isError: searchFailed, error: searchError, refetch: retrySearch } = useSearch(open ? searchTerm : "", guestToken);
  const wide = useMediaQuery(WIDE_QUERY);
  const coarse = useMediaQuery(COARSE_QUERY);
  // Desktop = a wide viewport with a fine pointer. Touch and narrow screens get no command hint.
  const desktop = wide && !coarse;
  // Resolve only the spaces the hits reference, in one batch. Members only.
  const hitSpaceIds = useMemo(() => [...new Set((hits ?? []).map((h) => h.spaceId).filter(Boolean))], [hits]);
  const resolved = useResolvedSpaces(hitSpaceIds, !isGuest);
  // The highlighted page id drives the preview, debounced so arrowing does not fetch per keypress.
  const [selected, setSelected] = useState("");
  const selectedPageId = selected.startsWith(CMD_PREFIX) ? "" : selected.startsWith(RECENT_PREFIX) ? selected.slice(RECENT_PREFIX.length) : selected;
  const debouncedSelected = useDebouncedValue(selectedPageId, 200);
  // The preview is not even mounted below the wide cut, so a narrow screen fires no preview fetches.
  const previewId = open && wide ? debouncedSelected : "";
  // Member hooks stay off for guests, and the guest preview uses the /published route instead.
  const pageQ = usePage(isGuest ? "" : previewId);
  const publishedQ = usePublished(isGuest ? "" : previewId);
  const guestQ = useGuestPublished(isGuest ? previewId : "", guestToken ?? "");
  // Skeletons are delay-gated. With nothing to preview the pane is not mounted.
  const nothingToPreview = !showPalette && !isFetching && (hits ?? []).length === 0;
  const split = wide && !nothingToPreview;
  const showListSkeleton = useDelayedFlag(isFetching && (hits ?? []).length === 0);
  const showPreviewSkeleton = useDelayedFlag(
    previewId.length > 0 && (isGuest ? guestQ.isFetching : pageQ.isFetching || publishedQ.isFetching),
  );

  // Keep the whole space summary so results can show the space icon.
  const spaceById = useMemo(() => {
    const m = new Map<string, { id: string; name: string; iconImageUrl?: string | null }>();
    for (const s of Object.values(resolved.data ?? {})) {
      if (s) m.set(s.id, { id: s.id, name: s.name || "Untitled space", iconImageUrl: s.iconImageUrl });
    }
    return m;
  }, [resolved.data]);

  const items = useMemo(
    () => (hits ?? []).map((h) => ({
      value: h.id,
      label: h.title || "Untitled",
      icon: h.icon ?? null,
      space: spaceById.get(h.spaceId) ?? null,
      snippet: h.snippet ?? "",
    })),
    [hits, spaceById],
  );

  const close = () => {
    onOpenChange(false);
    setInput("");
  };
  const go = (id: string) => {
    close();
    if (onNavigate) onNavigate(id); // the guest tree opens the page inside /share/…
    else navigate(`/p/${id}`);
  };

  // Page creation lives here because the palette unmounts with the dialog, and a
  // mutation's per-call callbacks do not fire after their component unmounts.
  const { activeSpaceId } = useActiveSpace();
  const createPage = useCreatePage();
  const [pickingTemplate, setPickingTemplate] = useState(false);
  const createIn = (templateId: string | null) => {
    if (!activeSpaceId || createPage.isPending) return;
    createPage.mutate(
      templateId ? { spaceId: activeSpaceId, templateId } : { spaceId: activeSpaceId, parentId: null, title: "Untitled" },
      { onSuccess: (p) => { if (p) navigate(`/p/${p.id}?edit=1`); }, onError: problemToast(t, "search.createPageFailed") },
    );
  };
  const runCommand = (id: CommandId) => {
    close();
    if (id === "new-page") createIn(null);
    else if (id === "new-page-from-template") setPickingTemplate(true);
    else {
      const to = COMMAND_ROUTES[id];
      if (to) navigate(to);
    }
  };

  return (
    <>
    <Dialog open={open} onOpenChange={(o) => { if (!o) setInput(""); onOpenChange(o); }}>
      {/* `sm:max-w-*` only caps DialogContent's `w-[calc(100vw-4rem)]`, so a 2rem gutter remains on
          narrow screens. flex-col so the input keeps its height and the results take the rest. */}
      <DialogContent className={`${wide ? WIDE_SIZE : NARROW_SIZE} flex flex-col gap-0 overflow-hidden p-0`} showCloseButton={false} position="top" data-testid="search-dialog" data-wide={wide ? "true" : "false"}>
        <DialogHeader className="sr-only"><DialogTitle>{t("search.placeholder")}</DialogTitle></DialogHeader>
        <Command
          shouldFilter={false}
          value={selected}
          onValueChange={setSelected}
          className="min-h-0 flex-1 bg-transparent"
          onKeyDown={(e) => {
            // Ctrl-j/k = list nav, the app-wide cmdk convention (Ctrl-n is browser-reserved).
            if (e.ctrlKey && (e.key === "j" || e.key === "k")) {
              e.preventDefault();
              e.currentTarget.dispatchEvent(new KeyboardEvent("keydown", { key: e.key === "j" ? "ArrowDown" : "ArrowUp", bubbles: true }));
            }
          }}
        >
          <CommandInput
            value={input}
            onValueChange={setInput}
            data-testid="search-input"
            placeholder={t("search.placeholder")}
            autoFocus
          />
          <div className="flex min-h-0 flex-1" data-testid="search-results">
            <CommandList className={`h-full max-h-none overflow-y-auto ${split ? "w-2/5 border-r" : "w-full"}`}>
              {showPalette ? (
                <MemberPalette query={query} desktop={desktop} onOpenPage={go} onRunCommand={runCommand} />
              ) : isFetching && items.length === 0 ? (
                // Row skeletons while results load (delay-gated: a fast query renders nothing)
                <div className="p-2">{showListSkeleton ? <PanelRowsSkeleton testid="search-list-skeleton" rows={5} /> : null}</div>
              ) : items.length === 0 ? (
                // A failed search must not show "nothing matched".
                searchFailed ? <div className="p-2"><LoadFailed testId="search-failed" error={searchError} onRetry={() => { void retrySearch(); }} /></div>
                  : input.trim() ? (
                    <CommandEmpty className="flex flex-col items-center gap-2 py-8 text-sm text-fg-dim">
                      <SearchX size={24} strokeWidth={1.5} aria-hidden="true" />
                      {t("search.noResults")}
                    </CommandEmpty>
                  ) : <div className="p-2 text-sm text-fg-dim">{t("search.placeholder")}</div>
              ) : (
                items.map((item) => (
                  <CommandItem
                    key={item.value}
                    value={item.value}
                    data-testid="search-item"
                    onSelect={go}
                    className="flex flex-col items-start gap-0.5"
                  >
                    <span className="text-sm">{item.icon && <span aria-hidden="true" className="mr-1" data-testid="search-item-icon">{item.icon}</span>}{item.label}</span>
                    {item.space && (
                      <span className="flex items-center gap-1 text-xs text-fg-dim" data-testid="search-item-space">
                        <SpaceIcon id={item.space.id} name={item.space.name} image={item.space.iconImageUrl} size={12} />
                        {item.space.name}
                      </span>
                    )}
                    {item.snippet && <span className="text-xs text-fg-dim" data-testid="search-snippet">{item.snippet}</span>}
                  </CommandItem>
                ))
              )}
            </CommandList>
            {/* Preview pane (>=1100px only), fed by the view-gated routes. A 404 leaves it empty;
                other failures show LoadFailed, which reveals nothing the result list has not. */}
            {split && <div className="h-full min-w-0 flex-1 overflow-y-auto p-4" data-testid="search-preview">
              {isGuest ? (
                // Guest pane: title and published body only.
                previewId && guestQ.data ? (
                  <>
                    <div className="min-w-0 truncate text-sm font-bold">{guestQ.data.title || t("common.untitled")}</div>
                    <div className="mt-3" data-testid="search-preview-body">
                      {guestQ.data.publishedMd
                        ? <PublishedBodyPreview body={guestQ.data.publishedMd} pageId={previewId} testid="search-preview-rendered" tokenOverride={guestToken} />
                        : <div className="text-xs text-fg-dim" data-testid="search-preview-unpublished">{t("search.previewUnpublished")}</div>}
                    </div>
                  </>
                ) : previewId && guestQ.isError ? (
                  <LoadFailed testId="search-preview-failed" onRetry={() => { void guestQ.refetch(); }} />
                ) : (
                  showPreviewSkeleton ? <ProseSkeleton testid="search-preview-skeleton" /> : null
                )
              ) : previewId && pageQ.data ? (
                <>
                  <div className="flex items-center gap-2">
                    <div className="min-w-0 flex-1 truncate text-sm font-bold">{pageQ.data.title || t("common.untitled")}</div>
                    {!pageQ.data.published && <span className="shrink-0 text-xs text-fg-dim" data-testid="search-preview-draft">{t("page.draft")}</span>}
                  </div>
                  <PageMeta createdBy={pageQ.data.createdBy} updatedBy={pageQ.data.updatedBy} updatedAt={pageQ.data.updatedAt} createdByName={pageQ.data.createdByName} createdByHasAvatar={pageQ.data.createdByHasAvatar} updatedByName={pageQ.data.updatedByName} updatedByHasAvatar={pageQ.data.updatedByHasAvatar} />
                  {/* Rendered like the real page. A draft shows a placeholder, and a failed fetch shows
                      LoadFailed, since "unpublished" would be wrong there. */}
                  <div className="mt-3" data-testid="search-preview-body">
                    {publishedQ.data?.publishedMd
                      ? <PublishedBodyPreview body={publishedQ.data.publishedMd} pageId={previewId} testid="search-preview-rendered" />
                      : publishedQ.isFetching
                        ? (showPreviewSkeleton ? <ProseSkeleton testid="search-preview-skeleton" /> : null)
                        : publishedQ.isError
                          ? <LoadFailed testId="search-preview-body-failed" onRetry={() => { void publishedQ.refetch(); }} />
                          : <div className="text-xs text-fg-dim" data-testid="search-preview-unpublished">{t("search.previewUnpublished")}</div>}
                  </div>
                </>
              ) : previewId && pageQ.isError ? (
                <LoadFailed testId="search-preview-failed" onRetry={() => { void pageQ.refetch(); }} />
              ) : (
                showPreviewSkeleton ? <ProseSkeleton testid="search-preview-skeleton" /> : null
              )}
            </div>}
          </div>
        </Command>
      </DialogContent>
    </Dialog>
    {!isGuest && (
      <TemplatePickerDialog
        open={pickingTemplate}
        spaceId={activeSpaceId}
        onClose={() => setPickingTemplate(false)}
        onPick={(templateId) => { setPickingTemplate(false); createIn(templateId); }}
      />
    )}
    </>
  );
}

const COMMAND_ICON: Record<CommandId, LucideIcon> = {
  "new-page": FilePlus,
  "new-page-from-template": FileStack,
  "recent-changes": Activity,
  templates: FileStack,
  "account-settings": Settings,
  "keyboard-shortcuts": Keyboard,
  admin: Shield,
  "toggle-theme": Moon,
};

function prefersDark(): boolean {
  try {
    return typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches;
  } catch {
    return false;
  }
}

// Member-only: mounted only when !isGuest.
function MemberPalette({ query, desktop, onOpenPage, onRunCommand }: {
  query: PaletteQuery;
  desktop: boolean;
  onOpenPage: (id: string) => void;
  onRunCommand: (id: CommandId) => void;
}) {
  const { t } = useTranslation();
  const { token, tenantId, sub } = useSession();
  const { activeSpaceId } = useActiveSpace();
  const space = useResolvedSpaceState(activeSpaceId);
  const surfaces = useAdminSurfaces();
  const { theme, setTheme } = useTheme();
  const recentKey = sub ? recentPagesKey(tenantId, sub) : null;
  const showRecents = query.mode === "search";
  // Read once per open: the list only changes when a page is opened, which closes this palette.
  const [stored] = useState(() => (recentKey ? readRecentPages(recentKey) : []));
  // One view-gated read per stored id, sharing usePage's query key so cached pages are reused.
  const recentQs = useQueries({
    queries: (showRecents ? stored : []).map((id) => ({
      queryKey: ["page", id],
      queryFn: () => apiFetch<PageMetaDto>(`/pages/${encodeURIComponent(id)}`, token),
      staleTime: 30_000,
      retry: false,
    })),
  });
  const deniedKey = recentQs
    .map((q, i) => (q.error instanceof ApiError && (q.error.status === 404 || q.error.status === 403) ? stored[i] : undefined))
    .filter((id): id is string => !!id)
    .join(",");
  useEffect(() => {
    if (!recentKey || !deniedKey) return;
    for (const id of deniedKey.split(",")) forgetRecentPage(recentKey, id);
  }, [recentKey, deniedKey]);
  const recents = stored.flatMap((id, i) => {
    const q = recentQs[i];
    // A failed or pending read renders nothing: a row exists only once the server has answered.
    if (!q || q.isError || !q.data) return [];
    return [{ id, title: q.data.title || t("common.untitled"), icon: q.data.icon ?? null }];
  });

  const resolvedTheme: "light" | "dark" = theme === "system" ? (prefersDark() ? "dark" : "light") : theme;
  const commands = filterCommands(
    availableCommands({
      // A failed capability/surface read is treated as "not allowed": the row is hidden, never offered.
      canCreatePage: !!activeSpaceId && !space.isError && (space.data?.capability === "edit" || space.data?.capability === "manage"),
      canEnterAdmin: !surfaces.isError && (surfaces.data?.length ?? 0) > 0,
      resolvedTheme,
    }),
    query.mode === "commands" ? query.term : "",
    (c: PaletteCommand) => t(c.labelKey),
  );
  const run = (id: CommandId) => {
    if (id === "toggle-theme") setTheme(resolvedTheme === "dark" ? "light" : "dark");
    onRunCommand(id);
  };

  return (
    <>
      {showRecents && recents.length > 0 && (
        <CommandGroup heading={t("search.recentPages")} data-testid="search-recents">
          {recents.map((r) => (
            <CommandItem key={r.id} value={`${RECENT_PREFIX}${r.id}`} onSelect={() => onOpenPage(r.id)} data-testid="search-recent-item">
              {r.icon ? <span aria-hidden="true" className="w-[14px] shrink-0 text-center text-[13px] leading-none" data-testid="search-recent-icon">{r.icon}</span> : <FileText size={14} className="shrink-0 text-fg-dim" />}
              <span className="truncate text-sm">{r.title}</span>
            </CommandItem>
          ))}
        </CommandGroup>
      )}
      {query.mode === "search" && desktop && (
        <div className="px-3 py-2 text-xs text-fg-dim" data-testid="search-commands-hint">{t("search.commandsHint")}</div>
      )}
      {query.mode === "commands" && (commands.length > 0 ? (
        <CommandGroup heading={t("search.commands")} data-testid="search-commands">
          {commands.map((c) => {
            const Icon = c.id === "toggle-theme" ? (resolvedTheme === "dark" ? Sun : Moon) : COMMAND_ICON[c.id];
            return (
              <CommandItem key={c.id} value={`${CMD_PREFIX}${c.id}`} onSelect={() => run(c.id)} data-testid="search-command" data-command={c.id}>
                <Icon size={14} className="shrink-0 text-fg-dim" />
                <span className="text-sm">{t(c.labelKey)}</span>
              </CommandItem>
            );
          })}
        </CommandGroup>
      ) : (
        <div className="py-6 text-center text-sm" data-testid="search-no-commands">{t("search.noCommands")}</div>
      ))}
    </>
  );
}

