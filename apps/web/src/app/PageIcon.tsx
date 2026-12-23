import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { SmilePlus } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "../components/ui/popover";
import type { EmojiEntry } from "../lib/emoji-data";
import { extractFrontmatterIcon } from "../lib/page-icon";
import { notify } from "../ui/toast";

// Optional per-page emoji icon, stored as frontmatter `icon:`. This file draws it and the picker, and
// the host's `onChange` writes it (edit-capable users only).

/** The small inline icon used in the tree, breadcrumbs, search rows, backlinks and hover cards. */
export function PageIconGlyph({ icon, className = "" }: { icon?: string | null; className?: string }) {
  if (!icon) return null;
  return <span aria-hidden="true" className={`inline-block flex-none leading-none ${className}`} data-testid="page-icon-glyph">{icon}</span>;
}

const RECENTS_KEY = "wks:emoji-recents";
const RECENTS_MAX = 16;

function readRecents(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENTS_KEY) ?? "[]") as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, RECENTS_MAX) : [];
  } catch { return []; }
}

export function pushRecent(list: readonly string[], icon: string): string[] {
  return [icon, ...list.filter((x) => x !== icon)].slice(0, RECENTS_MAX);
}

function writeRecents(list: string[]) {
  try { localStorage.setItem(RECENTS_KEY, JSON.stringify(list)); } catch { /* storage blocked: recents are optional */ }
}

type Category = { id: string; items: readonly EmojiEntry[] };

/** Pure: the entries whose Unicode name contains every word of `q` (case-insensitive). Exported for tests. */
export function searchEmoji(categories: readonly Category[], q: string, limit = 120): EmojiEntry[] {
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const out: EmojiEntry[] = [];
  for (const c of categories) {
    for (const e of c.items) {
      if (e[0] === q.trim() || words.every((w) => e[1].includes(w))) out.push(e);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

function EmojiButton({ emoji, label, onPick }: { emoji: string; label: string; onPick: (e: string) => void }) {
  return (
    <button type="button" className="flex h-8 w-8 items-center justify-center rounded text-xl leading-none hover:bg-panel-2 focus-visible:outline-2 focus-visible:outline-ring"
      aria-label={label} data-tip={label} data-testid="emoji-option" onClick={() => onPick(emoji)}>
      {emoji}
    </button>
  );
}

export function EmojiPicker({ onPick, onRemove }: { onPick: (emoji: string) => void; onRemove?: () => void }) {
  const { t } = useTranslation();
  const [categories, setCategories] = useState<readonly Category[] | null>(null);
  const [q, setQ] = useState("");
  const [recents, setRecents] = useState<string[]>(() => readRecents());
  // The dataset (~30 KB) loads when the picker first opens.
  useEffect(() => {
    let live = true;
    void import("../lib/emoji-data").then((m) => { if (live) setCategories(m.EMOJI_CATEGORIES); });
    return () => { live = false; };
  }, []);
  const hits = useMemo(() => (categories ? searchEmoji(categories, q) : []), [categories, q]);
  const pick = (e: string) => {
    const next = pushRecent(recents, e);
    setRecents(next);
    writeRecents(next);
    onPick(e);
  };
  const grid = (items: readonly EmojiEntry[]) => (
    <div className="grid grid-cols-8 gap-0.5">
      {items.map(([e, name]) => <EmojiButton key={e} emoji={e} label={name} onPick={pick} />)}
    </div>
  );
  return (
    <div className="flex w-[296px] flex-col gap-2" data-testid="emoji-picker">
      <div className="flex items-center gap-2">
        <input
          autoFocus
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={t("pageIcon.search")}
          aria-label={t("pageIcon.search")}
          className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
          data-testid="emoji-search"
        />
        {onRemove && (
          <button type="button" className="h-8 flex-none rounded-md px-2 text-sm text-fg-dim hover:bg-panel-2 hover:text-foreground" onClick={onRemove} data-testid="page-icon-remove">
            {t("pageIcon.remove")}
          </button>
        )}
      </div>
      <div className="max-h-[280px] overflow-y-auto pr-1">
        {!categories ? null : q.trim() ? (
          hits.length ? grid(hits) : <p className="px-1 py-4 text-center text-sm text-fg-dim" data-testid="emoji-no-results">{t("pageIcon.noResults")}</p>
        ) : (
          <>
            {recents.length > 0 && (
              <section className="mb-2">
                <h3 className="mb-1 px-1 text-xs font-medium text-fg-dim">{t("pageIcon.recent")}</h3>
                {grid(recents.map((e) => [e, e] as const))}
              </section>
            )}
            {categories.map((c) => (
              <section key={c.id} className="mb-2">
                <h3 className="mb-1 px-1 text-xs font-medium text-fg-dim">{t(`pageIcon.category.${c.id}`)}</h3>
                {grid(c.items)}
              </section>
            ))}
          </>
        )}
      </div>
    </div>
  );
}

/**
 * The title-area control: the icon (a picker button when editable), or "Add icon" on hover or focus for
 * users who can edit.
 */
export function PageIconControl({ icon, onChange }: { icon: string | null; onChange?: (icon: string | null) => void }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  if (!onChange) {
    return icon ? <span className="flex-none text-[30px] leading-tight" role="img" aria-label={t("pageIcon.label")} data-testid="page-icon">{icon}</span> : null;
  }
  const set = (v: string | null) => { setOpen(false); onChange(v); };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        {icon ? (
          <button type="button" className="flex-none rounded-md text-[30px] leading-tight hover:bg-panel-2 focus-visible:outline-2 focus-visible:outline-ring"
            aria-label={t("pageIcon.change")} data-tip={t("pageIcon.change")} data-testid="page-icon">
            {icon}
          </button>
        ) : (
          <button type="button"
            className="absolute -top-6 left-0 inline-flex flex-none items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-fg-dim opacity-0 [@media(hover:none)]:opacity-100 transition-opacity hover:bg-panel-2 hover:text-foreground focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-ring group-hover/title:opacity-100 group-focus-within/title:opacity-100 data-[state=open]:opacity-100"
            data-testid="page-icon-add">
            <SmilePlus size={14} aria-hidden="true" />
            {t("pageIcon.add")}
          </button>
        )}
      </PopoverTrigger>
      <PopoverContent align="start">
        <EmojiPicker onPick={(e) => set(e)} onRemove={icon ? () => set(null) : undefined} />
      </PopoverContent>
    </Popover>
  );
}

/**
 * The icon for one page surface: from the live draft while editing, else the published Markdown, else
 * the server's listing. `setIcon` exists only when the surface can edit.
 */
export function usePageIcon({ publishedMd, projected, canEdit }: { publishedMd?: string | null; projected?: string | null; canEdit: boolean }) {
  const { t } = useTranslation();
  const iconWriterRef = useRef<((icon: string | null) => boolean) | null>(null);
  const [draftIcon, setDraftIcon] = useState<string | null | undefined>(undefined);
  const onDraftIcon = useCallback((i: string | null | undefined) => setDraftIcon(i), []);
  const published = publishedMd != null ? extractFrontmatterIcon(publishedMd) : projected ?? null;
  const icon = draftIcon !== undefined ? draftIcon : published;
  const setIcon = useCallback((next: string | null) => {
    const ok = iconWriterRef.current?.(next) ?? false;
    if (!ok) notify.error(t("pageIcon.notReady"));
  }, [t]);
  return { icon, iconWriterRef, onDraftIcon, setIcon: canEdit ? setIcon : undefined };
}
