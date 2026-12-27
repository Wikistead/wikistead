import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { CornerDownRight, FileText, Loader2 } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { Command, CommandGroup, CommandInput, CommandItem, CommandList } from "../components/ui/command";
import { SpaceIcon } from "../ui/SpaceIcon";
import { LoadFailed } from "../ui/LoadFailed";
import { notify } from "../ui/toast";
import { useMovePage, useSearch, useSpaceNameSearch, useSpacesPage, type Page, type Space } from "../data/queries";
import { useSession } from "../session/SessionProvider";
import { lastVisibleChildId } from "./lazy-tree";
import { problemCodeKey, problemReasonKey } from "../data/problem-message";

/** The page being moved. `parentId` marks the current location (offered, but not selectable). */
export interface MoveSource { pageId: string; spaceId: string; title: string; parentId: string | null }

/** One place the page can go: under `parentId` in `spaceId`, or at that space's top level (null). */
export interface MoveDestination { key: string; spaceId: string; parentId: string | null; label: string; kind: "top" | "page" | "space"; current: boolean }

const BROWSE_LIMIT = 50;
const canWrite = (s: Space | undefined) => s?.capability === "edit" || s?.capability === "manage";

/**
 * Whether `candidateId` is the moved page or a descendant, as far as the loaded pages show. Unloaded
 * descendants cannot be walked, so the server rejects the cycle (400) and the dialog reports it.
 */
export function isSelfOrDescendant(candidateId: string, movedId: string, parentOf: ReadonlyMap<string, string | null>): boolean {
  let cur: string | null | undefined = candidateId;
  for (let hops = 0; cur && hops < 1000; hops++) {
    if (cur === movedId) return true;
    cur = parentOf.get(cur);
  }
  return false;
}

/**
 * Build the destination list from the known pages (loaded tree plus title-search hits) and spaces:
 *   - this space: its top level, then pages, excluding the page, its known descendants and the space
 *     home (a leaf);
 *   - other spaces (only when `acrossSpaces`): the top level of each space the user can write to.
 * The server re-checks edit/manage on every move and rejects cycles.
 */
export function buildMoveDestinations(args: {
  source: MoveSource;
  query: string;
  pages: readonly Pick<Page, "id" | "spaceId" | "parentId" | "title">[];
  spaces: readonly Space[];
  acrossSpaces: boolean;
  topLevelLabel: string;
  untitled: string;
}): { here: MoveDestination[]; elsewhere: MoveDestination[] } {
  const { source, pages, spaces, acrossSpaces, topLevelLabel, untitled } = args;
  const q = args.query.trim().toLowerCase();
  const matches = (label: string) => !q || label.toLowerCase().includes(q);
  const sourceSpace = spaces.find((s) => s.id === source.spaceId);
  const parentOf = new Map(pages.map((p) => [p.id, p.parentId] as const));

  const here: MoveDestination[] = [];
  if (matches(topLevelLabel)) {
    here.push({ key: `top:${source.spaceId}`, spaceId: source.spaceId, parentId: null, label: topLevelLabel, kind: "top", current: source.parentId === null });
  }
  const seen = new Set<string>();
  for (const p of pages) {
    if (p.spaceId !== source.spaceId || seen.has(p.id)) continue;
    seen.add(p.id);
    if (isSelfOrDescendant(p.id, source.pageId, parentOf)) continue;
    if (sourceSpace?.homePageId && p.id === sourceSpace.homePageId) continue;
    const label = p.title || untitled;
    if (!matches(label)) continue;
    here.push({ key: `page:${p.id}`, spaceId: p.spaceId, parentId: p.id, label, kind: "page", current: p.id === source.parentId });
    if (here.length > BROWSE_LIMIT) break;
  }

  const elsewhere: MoveDestination[] = [];
  if (acrossSpaces) {
    const seenSpaces = new Set<string>();
    for (const s of spaces) {
      if (s.id === source.spaceId || seenSpaces.has(s.id) || !canWrite(s)) continue;
      seenSpaces.add(s.id);
      const label = s.name || untitled;
      if (!matches(label)) continue;
      elsewhere.push({ key: `space:${s.id}`, spaceId: s.id, parentId: null, label, kind: "space", current: false });
    }
  }
  return { here, elsewhere };
}

/** The message shown when the server rejects a move. */
export function moveErrorKey(err: unknown): string {
  // A code the server names (a plan limit, a policy) is more exact than the move's own wording.
  const byCode = problemCodeKey(err);
  if (byCode) return byCode;
  const status = (err as { status?: number } | null)?.status;
  if (status === 403) return "sidebar.moveForbidden";
  if (status === 400) return "sidebar.moveInvalid";
  if (status === 409) return "sidebar.moveConflict";
  // Offline, a server fault, a rate limit: name the cause instead of "something went wrong".
  return problemReasonKey(err) ?? "toast.actionFailed";
}

/**
 * "Move to…": a searchable destination picker. It uses the drag-and-drop route
 * (`PATCH /pages/:id/move`), so the server checks the same things.
 */
export function MovePageDialog({ source, onClose, knownPages = [], acrossSpaces = false, onMoved }: {
  source: MoveSource | null;
  onClose: () => void;
  knownPages?: readonly Pick<Page, "id" | "spaceId" | "parentId" | "title">[];
  /** Offer other spaces. A cross-space move needs manage on the page, and the server refuses it otherwise. */
  acrossSpaces?: boolean;
  onMoved?: (dest: MoveDestination) => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  useEffect(() => { if (source) setQuery(""); }, [source]);
  const roster = useSpacesPage(source !== null);
  const spaceSearch = useSpaceNameSearch(acrossSpaces ? query : "");
  const pageSearch = useSearch(source ? query : "");
  const move = useMovePage();
  const { token } = useSession();
  // The destination's last child is read just before the move, and the list stays disabled meanwhile.
  const [resolving, setResolving] = useState<string | null>(null);
  const busy = move.isPending || resolving !== null;

  const pages = useMemo(() => {
    const hits = (pageSearch.data ?? []).map((h) => ({ id: h.id, spaceId: h.spaceId, parentId: null as string | null, title: h.title }));
    // known pages first: they carry their parent, so descendant exclusion can walk them
    return [...knownPages, ...hits.filter((h) => !knownPages.some((k) => k.id === h.id))];
  }, [knownPages, pageSearch.data]);
  const spaces = useMemo(() => {
    const byId = new Map<string, Space>();
    for (const s of [...(roster.data?.spaces ?? []), ...(spaceSearch.data?.spaces ?? [])]) if (!byId.has(s.id)) byId.set(s.id, s);
    return [...byId.values()];
  }, [roster.data, spaceSearch.data]);

  const { here, elsewhere } = useMemo(
    () => source
      ? buildMoveDestinations({ source, query, pages, spaces, acrossSpaces, topLevelLabel: t("sidebar.moveTopLevel"), untitled: t("common.untitled") })
      : { here: [], elsewhere: [] },
    [source, query, pages, spaces, acrossSpaces, t],
  );
  const searchFailed = query.trim() !== "" && (pageSearch.isError || (acrossSpaces && spaceSearch.isError));
  // Without the roster the space rules cannot be applied, so offer nothing until it loads.
  const rosterFailed = roster.isError;
  const rosterPending = !rosterFailed && roster.data === undefined;

  const pick = async (d: MoveDestination) => {
    if (!source || d.current || busy || roster.isError || roster.data === undefined) return;
    // Append at the end of the destination. The move route places the page after `afterId` (first when
    // null), so the last visible child is read just before moving.
    setResolving(d.key);
    let afterId: string | null;
    try {
      afterId = await lastVisibleChildId({ token, spaceId: d.spaceId, parentId: d.parentId, excludeId: source.pageId });
    } catch (e) {
      setResolving(null);
      notify.error(t(moveErrorKey(e)));
      return;
    }
    setResolving(null);
    move.mutate(
      { pageId: source.pageId, fromSpaceId: source.spaceId, toSpaceId: d.spaceId, parentId: d.parentId, afterId },
      {
        onSuccess: () => {
          notify.success(t("sidebar.moved", { name: source.title || t("common.untitled"), dest: d.label }));
          onMoved?.(d);
          onClose();
        },
        // The dialog stays open on a rejection so the user can pick somewhere else.
        onError: (e) => notify.error(t(moveErrorKey(e))),
      },
    );
  };

  const row = (d: MoveDestination) => (
    <CommandItem
      key={d.key}
      value={d.key}
      disabled={d.current || busy}
      onSelect={() => { void pick(d); }}
      data-testid="move-destination"
      data-dest={d.key}
      data-current={d.current ? "" : undefined}
    >
      {d.kind === "space"
        ? <SpaceIcon id={d.spaceId} name={d.label} image={spaces.find((s) => s.id === d.spaceId)?.iconImageUrl} size={14} />
        : d.kind === "top" ? <CornerDownRight size={14} className="text-fg-dim" /> : <FileText size={14} className="text-fg-dim" />}
      <span className="min-w-0 flex-1 truncate">{d.label}</span>
      {d.current && <span className="flex-none text-xs text-fg-dim">{t("sidebar.moveCurrent")}</span>}
      {(resolving === d.key || (move.isPending && move.variables?.parentId === d.parentId && move.variables?.toSpaceId === d.spaceId)) && <Loader2 size={13} className="animate-spin" />}
    </CommandItem>
  );

  return (
    <Dialog open={source !== null} onOpenChange={(o) => { if (!o) onClose(); }} size="md">
      <DialogContent data-testid="move-dialog" className="gap-3">
        <DialogHeader>
          <DialogTitle>{t("sidebar.moveTitle", { name: source?.title || t("common.untitled") })}</DialogTitle>
          <DialogDescription>{t("sidebar.moveHint")}</DialogDescription>
        </DialogHeader>
        <Command shouldFilter={false} className="rounded-md border border-border">
          <CommandInput value={query} onValueChange={setQuery} placeholder={t("sidebar.moveSearch")} data-testid="move-search" />
          <CommandList className="max-h-[50dvh]">
            {rosterFailed && (
              <div className="px-3 py-2"><LoadFailed testId="move-roster-failed" onRetry={() => { void roster.refetch(); }} /></div>
            )}
            {rosterPending && (
              <div className="px-3 py-3" data-testid="move-roster-loading" role="status" aria-label={t("common.loading")}>
                <Loader2 size={14} className="animate-spin text-fg-dim" />
              </div>
            )}
            {!rosterFailed && !rosterPending && searchFailed && (
              <div className="px-3 py-2"><LoadFailed testId="move-search-failed" error={pageSearch.error} onRetry={() => { void pageSearch.refetch(); if (acrossSpaces) void spaceSearch.refetch(); }} /></div>
            )}
            {/* Every failure is handled by the gate itself, and a failure is kept apart from "no match". */}
            {!roster.isError && !rosterPending && !(query.trim() !== "" && (pageSearch.isError || (acrossSpaces && spaceSearch.isError))) && here.length === 0 && elsewhere.length === 0 && (
              <p className="m-0 px-3 py-4 text-center text-sm text-fg-dim" data-testid="move-no-match">{t("sidebar.moveNoMatch")}</p>
            )}
            {!rosterFailed && !rosterPending && here.length > 0 && <CommandGroup heading={t("sidebar.moveThisSpace")} data-testid="move-group-here">{here.map(row)}</CommandGroup>}
            {!rosterFailed && !rosterPending && elsewhere.length > 0 && <CommandGroup heading={t("sidebar.moveOtherSpaces")} data-testid="move-group-elsewhere">{elsewhere.map(row)}</CommandGroup>}
          </CommandList>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
