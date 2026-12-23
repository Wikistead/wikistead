import { Fragment } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { ChevronRight, MoreHorizontal } from "lucide-react";
import { useAncestorTitles, type AncestorTitle } from "../data/queries";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from "../components/ui/dropdown-menu";

// The page header's trail: space / parents / current page. Ancestors come from the view-checked
// `/spaces/:id/pages/ancestors` route, which stops at the first page the user may not see. A long trail
// folds its middle into a "…" menu.

export type Crumb = { id: string; label: string; to: string | null; icon?: string | null };

// Ancestors kept visible around the "…" (first and last).
const KEEP_HEAD = 1;
const KEEP_TAIL = 1;

/**
 * Pure: split the trail into the crumbs drawn inline and the ones folded into "…". The space and the
 * current page are never folded, and `compact` (phones) folds every ancestor. Exported for tests.
 */
export function layoutCrumbs(space: Crumb | null, ancestors: Crumb[], current: Crumb | null, compact = false): { head: Crumb[]; hidden: Crumb[]; tail: Crumb[] } {
  const head: Crumb[] = space ? [space] : [];
  const tail: Crumb[] = current ? [current] : [];
  if (compact) return { head, hidden: ancestors, tail };
  if (ancestors.length <= KEEP_HEAD + KEEP_TAIL) return { head: [...head, ...ancestors], hidden: [], tail };
  return {
    head: [...head, ...ancestors.slice(0, KEEP_HEAD)],
    hidden: ancestors.slice(KEEP_HEAD, ancestors.length - KEEP_TAIL),
    tail: [...ancestors.slice(ancestors.length - KEEP_TAIL), ...tail],
  };
}

const CRUMB = "min-w-0 max-w-[14rem] truncate rounded px-1.5 py-0.5 text-sm";
const LINK = `${CRUMB} text-fg-dim hover:bg-panel-2 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring`;

function Sep() {
  return <ChevronRight size={14} className="flex-none text-fg-dim opacity-60" aria-hidden="true" />;
}

function CrumbItem({ c, current }: { c: Crumb; current: boolean }) {
  if (current || !c.to) {
    return <span className={`${CRUMB} font-medium text-foreground`} aria-current={current ? "page" : undefined} data-testid="breadcrumb-current" data-tip={c.label}>{c.icon && <span aria-hidden="true" className="mr-1" data-testid="breadcrumb-icon">{c.icon}</span>}{c.label}</span>;
  }
  return <Link to={c.to} className={LINK} data-testid="breadcrumb-link" data-tip={c.label}>{c.icon && <span aria-hidden="true" className="mr-1" data-testid="breadcrumb-icon">{c.icon}</span>}{c.label}</Link>;
}

export function BreadcrumbTrail({ head, hidden, tail }: { head: Crumb[]; hidden: Crumb[]; tail: Crumb[] }) {
  const { t } = useTranslation();
  const all = [...head, ...(hidden.length ? [null] : []), ...tail];
  const lastIdx = all.length - 1;
  return (
    <nav aria-label={t("page.breadcrumbs")} className="min-w-0" data-testid="breadcrumbs">
      <ol className="flex min-w-0 items-center gap-0.5">
        {all.map((c, i) => (
          <Fragment key={c ? c.id : "collapsed"}>
            {i > 0 && <li aria-hidden="true" className="flex"><Sep /></li>}
            <li className="flex min-w-0">
              {c ? <CrumbItem c={c} current={i === lastIdx && tail.length > 0} /> : (
                <DropdownMenu modal={false}>
                  <DropdownMenuTrigger asChild>
                    <button type="button" className={`${LINK} inline-flex items-center`} aria-label={t("page.breadcrumbsMore")} data-tip={t("page.breadcrumbsMore")} data-testid="breadcrumb-collapsed">
                      <MoreHorizontal size={14} aria-hidden="true" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" data-testid="breadcrumb-collapsed-menu">
                    {hidden.map((h) => (
                      <DropdownMenuItem key={h.id} asChild>
                        <Link to={h.to ?? "#"} data-testid="breadcrumb-collapsed-link">{h.label}</Link>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </li>
          </Fragment>
        ))}
      </ol>
    </nav>
  );
}

/** Member trail for an open page. `spaceName` labels the root. On the space home (`isHome`) the space
 *  crumb is also the page crumb. */
export function Breadcrumbs({ spaceId, spaceName, homePageId, pageId, title, icon, isHome, compact }: {
  spaceId?: string; spaceName?: string; homePageId?: string | null; pageId?: string; title: string; icon?: string | null; isHome?: boolean; compact?: boolean;
}) {
  const { t } = useTranslation();
  const wanted = spaceId && pageId && !isHome ? [{ spaceId, pageId }] : [];
  const anc = useAncestorTitles(wanted, wanted.length > 0);
  const chain: AncestorTitle[] = (pageId && anc.data?.[pageId]) || [];
  const untitled = t("common.untitled");
  const space: Crumb | null = spaceId && spaceName ? { id: `space:${spaceId}`, label: spaceName, to: isHome ? null : `/spaces/${spaceId}` } : null;
  // The space crumb already stands for the home, so a home ancestor is not drawn twice.
  const ancestors: Crumb[] = chain.filter((a) => a.id !== homePageId).map((a) => ({ id: a.id, label: a.title || untitled, to: `/p/${a.id}`, icon: a.icon ?? null }));
  const current: Crumb | null = isHome ? null : { id: pageId ?? "current", label: title || untitled, to: null, icon: icon ?? null };
  // On the home the space crumb itself is the current location.
  const parts = layoutCrumbs(space, ancestors, current, compact);
  if (isHome && space) return <BreadcrumbTrail head={[]} hidden={[]} tail={[space]} />;
  return <BreadcrumbTrail {...parts} />;
}
