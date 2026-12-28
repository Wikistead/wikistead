import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { LoadFailed } from "../ui/LoadFailed";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { Command, CommandInput, CommandList, CommandItem, CommandEmpty } from "../components/ui/command";
import { useSearch, useResolvedSpaces } from "../data/queries";
import { useDebouncedValue } from "../search/useDebouncedValue";
import { HitPreviewPane } from "../search/HitPreviewPane";
import { SpaceIcon } from "../ui/SpaceIcon";

// Page picker for `:::embed-page`. GET /search only returns pages the user can view. A raw page id
// can also be typed. onPick's title is null then, and on cancel.
export function PageEmbedPicker({ open, onPick }: { open: boolean; onPick: (pageId: string | null, title?: string | null) => void }) {
  const { t } = useTranslation();
  const [input, setInput] = useState("");
  const debounced = useDebouncedValue(input, 250);
  const { data: hits, isError: searchFailed, error: searchError, refetch: retrySearch } = useSearch(debounced);
  const hitSpaceIds = useMemo(() => [...new Set((hits ?? []).map((h) => h.spaceId).filter(Boolean))], [hits]);
  const resolved = useResolvedSpaces(hitSpaceIds);
  const space = (id: string) => resolved.data?.[id] ?? null;
  const spaceName = (id: string) => space(id)?.name ?? "";
  // Debounced so arrowing doesn't fetch a preview per keypress.
  const [selected, setSelected] = useState("");
  const previewId = useDebouncedValue(selected, 200);

  const close = (id: string | null, title?: string | null) => { setInput(""); onPick(id, title ?? null); };
  // A typed raw id, for pages search can't find (e.g. not indexed yet).
  const raw = input.trim();
  const looksLikeId = raw.length > 0 && !/\s/.test(raw);
  // cmdk doesn't re-select when a controlled list changes, so highlight the first hit until the user
  // navigates.
  const userNavRef = useRef(false);
  useEffect(() => { userNavRef.current = false; }, [raw]);
  useEffect(() => {
    if (userNavRef.current) return;
    const ids = (hits ?? []).map((h) => h.id);
    const target = ids.length > 0 ? ids[0]! : looksLikeId ? `__raw__${raw}` : "";
    if (selected !== target) setSelected(target);
  }, [hits, looksLikeId, raw, selected]);

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) close(null); }}>
      {/* Fixed height so the preview doesn't resize the modal. */}
      <DialogContent className="sm:max-w-5xl overflow-hidden p-0 flex flex-col h-[min(72dvh,44rem)]" showCloseButton={false}>
        <DialogHeader className="sr-only"><DialogTitle>{t("embedPicker.title")}</DialogTitle></DialogHeader>
        <Command
          shouldFilter={false}
          value={selected}
          onValueChange={setSelected}
          className="flex min-h-0 flex-1 flex-col bg-transparent"
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" || e.key === "ArrowUp" || (e.ctrlKey && (e.key === "j" || e.key === "k"))) userNavRef.current = true;
            // Ctrl-j/k navigate (browsers reserve Ctrl-n).
            if (e.ctrlKey && (e.key === "j" || e.key === "k")) {
              e.preventDefault();
              e.currentTarget.dispatchEvent(new KeyboardEvent("keydown", { key: e.key === "j" ? "ArrowDown" : "ArrowUp", bubbles: true }));
            }
          }}
        >
          <CommandInput
            value={input}
            onValueChange={setInput}
            data-testid="embed-picker-input"
            placeholder={t("embedPicker.placeholder")}
            autoFocus
          />
          <div className="flex min-h-0 flex-1">
            <CommandList
              className="min-w-0 flex-1 min-h-0 max-h-none overflow-y-auto md:max-w-xs md:border-r md:border-border"
              // Only real pointer movement counts, so new results still auto-select.
              onPointerMove={() => { userNavRef.current = true; }}
            >
              {/* A failed search is not the same as no match. */}
              {searchFailed
                ? <div className="p-2"><LoadFailed testId="embed-picker-failed" error={searchError} onRetry={() => { void retrySearch(); }} /></div>
                : <CommandEmpty>{t("embedPicker.empty")}</CommandEmpty>}
              {(hits ?? []).map((h) => (
                <CommandItem key={h.id} value={h.id} onSelect={() => close(h.id, h.title || null)} data-testid="embed-picker-item">
                  <div className="flex min-w-0 items-center gap-2">
                    {space(h.spaceId) && <SpaceIcon id={h.spaceId} name={spaceName(h.spaceId)} image={space(h.spaceId)!.iconImageUrl} size={12} />}
                    <div className="flex min-w-0 flex-col">
                      <span className="truncate">{h.title || t("common.untitled")}</span>
                      {/* Space and snippet tell same-name pages apart. */}
                      <span className="truncate text-xs text-fg-dim">
                        {spaceName(h.spaceId)}{spaceName(h.spaceId) && h.snippet ? " · " : ""}{h.snippet ?? ""}
                      </span>
                    </div>
                  </div>
                </CommandItem>
              ))}
              {looksLikeId && (
                <CommandItem value={`__raw__${raw}`} onSelect={() => close(raw)} data-testid="embed-picker-raw">
                  {t("embedPicker.useId", { id: raw })}
                </CommandItem>
              )}
            </CommandList>
            <HitPreviewPane pageId={open ? previewId : ""} testid="embed-picker-preview" />
          </div>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
