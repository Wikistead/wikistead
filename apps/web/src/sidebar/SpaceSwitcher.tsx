import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronUp, ChevronsUpDown, FolderDown, Loader2, Pin, Plus, Settings, Shapes } from "lucide-react";
import { Command, CommandInput, CommandList, CommandItem, CommandGroup, CommandSeparator } from "../components/ui/command";
import { SpaceIcon } from "../ui/SpaceIcon";
import { Skeleton } from "../ui/Skeleton";
import { LoadFailed } from "../ui/LoadFailed";
import { cn } from "../lib/utils";
import { useSpaceNameSearch, useSpacesByName, type Space } from "../data/queries";
import { visibleSpaces, recordRecentSpace } from "./space-recent";

// The space switcher. Every member has a personal space, so listing everything does not scale: the
// default view is the current space plus recents, and search covers all viewable spaces.

export function SpaceSwitcher({
  spaces, hasMoreSpaces = false, currentId, currentSpace, pending = false, onSelect, onNewSpace, canCreateSpace = true, onExportSpace, onOpenTopics, exportingSpace = false,
  onOpenSettings, settingsLabel,
  pinnedSpaceIds = [], onTogglePin, onMovePin,
}: {
  spaces: Space[];
  // Whether the roster has more pages, which drives the "show all" entry. A boolean, since the client does
  // not know how many spaces it cannot see.
  hasMoreSpaces?: boolean;
  currentId: string | undefined;
  currentSpace: Space | undefined;
  // `currentSpace` is undefined both while the space is resolving and when there is definitely none.
  // `pending` says which, so the switcher shows a skeleton instead of "No space" (as the tree does).
  pending?: boolean;
  onSelect: (id: string) => void;
  onNewSpace: () => void;
  // Opens the space settings (rename, export, import). Absent when no tab is reachable.
  // `settingsLabel` names the tab it opens (a moderator lands on moderation).
  onOpenSettings?: () => void;
  settingsLabel?: string;
  // Hide the entry when the tenant role forbids creating spaces. UI only, since the server enforces it
  // and a stale flag still surfaces the 403 reason as a toast.
  canCreateSpace?: boolean;
  // Pinned space ids (server order, view-checked) and the ★ toggle. Pinned spaces render first and
  // are never folded out of the bounded list.
  pinnedSpaceIds?: string[];
  onTogglePin?: (spaceId: string) => void;
  // Reorder: move a pinned space up or down.
  onMovePin?: (spaceId: string, dir: -1 | 1) => void;
  // Markdown ZIP export, passed only for members without access to space settings. The archive is
  // view-filtered.
  onExportSpace?: () => void;
  // Open the space's Topics view (absent where it cannot be offered).
  onOpenTopics?: () => void;
  exportingSpace?: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState(false); // "show all", the full name-sorted list
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!boxRef.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => { document.removeEventListener("mousedown", onDown, true); document.removeEventListener("keydown", onKey, true); };
  }, [open]);

  // Focus the search input with preventScroll: cmdk's `autoFocus` scrolls the overflow-hidden
  // sidebar horizontally and shifts the header.
  const focusSearch = () => boxRef.current?.querySelector<HTMLInputElement>("[data-slot=command-input]")?.focus({ preventScroll: true });
  useEffect(() => { if (open) { focusSearch(); setExpanded(false); } }, [open]); // reset "show all" on each open

  // A typed query asks the server. `hasMore` shows "more matches" without a total, so the count
  // cannot be used to probe how many spaces exist.
  const search = useSpaceNameSearch(query);
  const searching = query.trim().length > 0;
  // "Show all" pages the server's name-ordered walk, since the client does not hold the whole roster.
  // Pages load only when the user asks (the load-more item below).
  const byName = useSpacesByName(!searching && expanded);
  const allByName = useMemo(() => (byName.data?.pages ?? []).flatMap((p) => p.spaces), [byName.data]);
  const list = useMemo(
    () => (!searching && expanded
      ? allByName
      : visibleSpaces(searching ? (search.data?.spaces ?? []) : spaces, currentId, query, pinnedSpaceIds)),
    [spaces, currentId, query, expanded, pinnedSpaceIds, searching, search.data, allByName],
  );
  // Offered whenever the bounded default may be hiding spaces. No count: the client only holds the
  // first page, so any number would understate.
  const showAllEntry = !searching && !expanded && (hasMoreSpaces || spaces.length > list.length);
  const moreMatches = searching && (search.data?.hasMore ?? false);
  // Failures fall through `?? []` into `list`, so they are tracked separately from "no match".
  const listFailed = searching ? search.isError : (!searching && expanded ? byName.isError : false);

  const select = (id: string) => { onSelect(id); recordRecentSpace(id); setOpen(false); setQuery(""); };
  // Kept outside the `pending` ternary so the empty-state discovery checker does not read "No space"
  // as gated on a failed fetch.
  const label = currentSpace?.name || t("sidebar.noSpace");

  return (
    <div className="relative min-w-0 flex-1" ref={boxRef}>
      <button
        type="button"
        data-testid="space-switcher"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full min-w-0 cursor-pointer items-center gap-1 rounded-sm px-1 py-0.5 font-semibold text-foreground transition-colors duration-[120ms] hover:bg-panel-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {/* Skeleton while the space resolves. "No space" shows only when there definitely is none. */}
        {pending ? (
          <span data-testid="space-switcher-pending"><Skeleton w="w-24" h="h-4" /></span>
        ) : (
          <>
            {currentSpace && <SpaceIcon id={currentSpace.id} name={currentSpace.name} image={currentSpace.iconImageUrl} size={20} data-testid="space-icon" />}
            <span className="overflow-hidden text-ellipsis whitespace-nowrap">{label}</span>
          </>
        )}
        <ChevronsUpDown size={14} className="flex-none" />
      </button>
      {/* Not a Radix menu, so it borrows DropdownMenu's tw-animate-css entrance. */}
      {open && (
        <div className="absolute left-0 top-full z-50 mt-1 w-64 max-w-[calc(var(--sidebar-w,var(--rail-w))-0.75rem)] rounded-md border border-border bg-popover text-popover-foreground shadow-md origin-top-left animate-in fade-in-0 zoom-in-95 slide-in-from-top-2" data-testid="space-menu">
          <Command shouldFilter={false} className="bg-transparent">
            <CommandInput value={query} onValueChange={setQuery} placeholder={t("sidebar.searchSpaces")} data-testid="space-search" />
            <CommandList className="max-h-[40dvh]">
              {/* `list` is also empty on failure, so the failure is shown separately from no-match. */}
              {listFailed && (
                <div className="px-3 py-2" data-testid="space-menu-failed">
                  <LoadFailed
                    testId="space-menu-failed-body"
                    onRetry={() => { void (searching ? search.refetch() : byName.refetch()); }}
                  />
                </div>
              )}
              {/* Not <CommandEmpty>: the action items below keep cmdk's count above 0, so it would
                  never render. Filtering is app-side (shouldFilter is off). */}
              {!listFailed && query.trim() !== "" && list.length === 0 && (
                <div className="px-3 py-4 text-center text-sm text-muted-foreground" data-testid="space-empty">
                  {t("sidebar.noSpacesMatch")}
                </div>
              )}
              <CommandGroup>
                {list.map((s) => {
                  const pinIdx = pinnedSpaceIds.indexOf(s.id);
                  const pinned = pinIdx >= 0;
                  // Hover-revealed pin controls. stopPropagation on pointerdown and click so a control
                  // never selects the space.
                  const guard = (e: { stopPropagation(): void; preventDefault(): void }) => { e.stopPropagation(); e.preventDefault(); };
                  // `aria-disabled` instead of `disabled` for movePinUp/Down, because disabled controls never
                  // fire pointerover and the tooltip would not show. Their onClick handlers no-op.
                  const ctlBtn = "touch-hit flex flex-none cursor-pointer rounded-sm p-0.5 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring aria-disabled:cursor-not-allowed aria-disabled:opacity-40";
                  // Also revealed on the highlighted row (cmdk's data-selected) and on focus-within for
                  // keyboard users.
                  const revealOnKeyboard = "[@media(hover:none)]:opacity-100 group-data-[selected=true]/space:opacity-100 focus-within:opacity-100";
                  return (
                    <CommandItem key={s.id} value={`space:${s.id}`} onSelect={() => select(s.id)} data-testid="space-option" className="group/space">
                      <SpaceIcon id={s.id} name={s.name} image={s.iconImageUrl} size={18} />
                      <span className="truncate">{s.name || t("sidebar.untitledSpace")}</span>
                      {onTogglePin && (
                        <span className="ml-auto flex flex-none items-center gap-0.5">
                          {pinned && onMovePin && !query.trim() && !expanded && (
                            <span className={cn("flex gap-0.5 transition-opacity duration-[120ms] group-hover/space:opacity-100", revealOnKeyboard, "opacity-0")}>
                              <button type="button" className={ctlBtn} aria-disabled={pinIdx === 0} data-tip={t("sidebar.movePinUp")} aria-label={t("sidebar.movePinUp")} data-testid="space-pin-up" onPointerDown={guard} onClick={(e) => { guard(e); if (pinIdx !== 0) onMovePin(s.id, -1); }}><ChevronUp size={13} /></button>
                              <button type="button" className={ctlBtn} aria-disabled={pinIdx === pinnedSpaceIds.length - 1} data-tip={t("sidebar.movePinDown")} aria-label={t("sidebar.movePinDown")} data-testid="space-pin-down" onPointerDown={guard} onClick={(e) => { guard(e); if (pinIdx !== pinnedSpaceIds.length - 1) onMovePin(s.id, 1); }}><ChevronDown size={13} /></button>
                            </span>
                          )}
                          <button
                            type="button"
                            className={cn(ctlBtn, "transition-opacity duration-[120ms] group-hover/space:opacity-100", revealOnKeyboard, pinned ? "opacity-100" : "opacity-0")}
                            data-tip={pinned ? t("sidebar.unpin") : t("sidebar.pin")}
                            aria-label={pinned ? t("sidebar.unpin") : t("sidebar.pin")}
                            aria-pressed={pinned}
                            data-testid="space-pin-toggle"
                            onPointerDown={guard}
                            onClick={(e) => { guard(e); onTogglePin(s.id); }}
                          >
                            <Pin size={13} className={pinned ? "fill-current" : undefined} />
                          </button>
                        </span>
                      )}
                    </CommandItem>
                  );
                })}
                {showAllEntry && (
                  // The default list is capped, so offer a selectable "show all" item that browses
                  // every viewable space by name, paged by the server.
                  <CommandItem value="__show-all" onSelect={() => setExpanded(true)} data-testid="space-show-all" className="text-muted-foreground">
                    {t("sidebar.showAllSpaces")}
                  </CommandItem>
                )}
                {!searching && expanded && byName.hasNextPage && (
                  <CommandItem value="__show-more" disabled={byName.isFetchingNextPage} onSelect={() => { void byName.fetchNextPage(); }} data-testid="space-show-more" className="text-muted-foreground">
                    {byName.isFetchingNextPage ? <Loader2 size={13} className="animate-spin" /> : null} {t("sidebar.moreSpaces")}
                  </CommandItem>
                )}
                {moreMatches && (
                  <div className="px-2 py-1.5 text-xs text-muted-foreground" data-testid="space-more-matches">
                    {t("sidebar.moreSpaceMatches")}
                  </div>
                )}
              </CommandGroup>
              <CommandSeparator />
              {/* Space actions are kept short: settings, then new space. Rename, export and import
                  live in settings. */}
              <CommandGroup>
                {currentSpace && onOpenSettings && (
                  <CommandItem value="__settings" onSelect={() => { setOpen(false); onOpenSettings(); }} data-testid="space-menu-settings">
                    <Settings size={13} /> {settingsLabel ?? t("sidebar.spaceSettings")}
                  </CommandItem>
                )}
                {currentSpace && onOpenTopics && (
                  <CommandItem value="__topics" onSelect={() => { setOpen(false); onOpenTopics(); }} data-testid="space-menu-topics">
                    <Shapes size={13} /> {t("topics.menuItem")}
                  </CommandItem>
                )}
                {/* Export for members without access to settings. The menu stays open, with the item
                    disabled and spinning, while the archive is generated. */}

                {currentSpace && onExportSpace && (
                  <CommandItem value="__export" disabled={exportingSpace} onSelect={() => { if (!exportingSpace) onExportSpace(); }} data-testid="space-export">
                    {exportingSpace ? <Loader2 size={13} className="animate-spin" /> : <FolderDown size={13} />} {t("export.spaceItem")}
                  </CommandItem>
                )}
                {canCreateSpace && (
                  <CommandItem value="__new" onSelect={() => { onNewSpace(); setOpen(false); }} data-testid="space-new">
                    <Plus size={13} /> {t("sidebar.newSpace")}
                  </CommandItem>
                )}
              </CommandGroup>
            </CommandList>
          </Command>
        </div>
      )}
    </div>
  );
}
