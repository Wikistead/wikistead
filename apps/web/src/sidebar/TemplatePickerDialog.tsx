import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { LoadFailed } from "../ui/LoadFailed";
import { EmptyState } from "../ui/EmptyState";
import { FileStack } from "lucide-react";
import { TemplateBodyPreview } from "../editor/TemplateBodyPreview";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { Button } from "../ui/Button";
import { useTemplates, useTemplateBody, type TemplateSummary } from "../data/queries";
import { PanelRowsSkeleton, ProseSkeleton, useDelayedFlag } from "../ui/Skeleton";

// The "create from template" picker: viewable templates grouped by scope, with a read-only preview.
// The server re-checks template view and destination edit.
export function TemplatePickerDialog({
  open,
  spaceId,
  onClose,
  onPick,
}: {
  open: boolean;
  spaceId: string | null;
  onClose: () => void;
  onPick: (templateId: string) => void;
}) {
  const { t } = useTranslation();
  const { data, isLoading, isError, refetch } = useTemplates(open);
  const showListSkeleton = useDelayedFlag(isLoading);
  const [selected, setSelected] = useState<string | null>(null);
  const body = useTemplateBody(open ? selected : null);
  const bodyLoading = body.isLoading || !body.data;
  // isError wins over bodyLoading in the ternary below, so this flag ignores errors.
  const showPreviewSkeleton = useDelayedFlag(!!selected && bodyLoading);
  const selectedRef = useRef<HTMLButtonElement | null>(null);
  // Keep the highlighted row visible while keyboard navigation walks a long list.
  useEffect(() => { selectedRef.current?.scrollIntoView({ block: "nearest" }); }, [selected]);

  // Group into scope buckets. Space templates are shown only for the current space.
  const groups = useMemo(() => {
    const all = data ?? [];
    return [
      { key: "personal", items: all.filter((x) => x.scope === "personal") },
      // With a space (the sidebar), only that space's templates. With null (the insert picker, which
      // does not know the page's space), every viewable space template.
      { key: "space", items: all.filter((x) => x.scope === "space" && (spaceId == null || x.spaceId === spaceId)) },
      { key: "tenant", items: all.filter((x) => x.scope === "tenant") },
    ].filter((g) => g.items.length > 0);
  }, [data, spaceId]);

  const empty = !isLoading && groups.length === 0;

  // Same keyboard model as PageEmbedPicker: the first candidate is highlighted, and Ctrl-j/k or arrows
  // move over the flattened top-to-bottom order across groups.
  const flat = useMemo(() => groups.flatMap((g) => g.items), [groups]);
  useEffect(() => {
    if (flat.length === 0) { if (selected !== null) setSelected(null); return; }
    if (!flat.some((i) => i.id === selected)) setSelected(flat[0]!.id);
  }, [flat, selected]);
  const moveSelection = (delta: number) => {
    if (flat.length === 0) return;
    const cur = flat.findIndex((i) => i.id === selected);
    const next = cur < 0 ? 0 : Math.min(flat.length - 1, Math.max(0, cur + delta));
    setSelected(flat[next]!.id);
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "j")) { e.preventDefault(); moveSelection(+1); }
    else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "k")) { e.preventDefault(); moveSelection(-1); }
    else if (e.key === "Enter" && selected) { e.preventDefault(); onPick(selected); }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent data-testid="template-picker" className="sm:max-w-[720px] max-h-[85dvh] overflow-hidden" onKeyDown={onKeyDown}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><FileStack size={16} /> {t("templatePicker.title")}</DialogTitle>
        </DialogHeader>
        {isLoading ? (
          showListSkeleton && <div className="py-2"><PanelRowsSkeleton testid="template-picker-skeleton" /></div>
        ) : empty ? (
          isError
            ? <LoadFailed testId="template-picker-failed" onRetry={() => { void refetch(); }} />
            : <EmptyState icon={FileStack} message={t("templatePicker.empty")} className="min-h-[12rem]" data-testid="template-picker-empty" />
        ) : (
          // min-w-0: otherwise wide previews (mermaid, tables) push the right pane out of the dialog.
          <div className="flex min-h-0 max-h-[85dvh] h-auto w-full max-w-full min-w-0 flex-col gap-3 md:h-[60dvh] md:max-h-[60dvh] md:flex-row">
            {/* Left: the grouped list. */}
            <ul className="w-full max-h-[35dvh] min-w-0 min-h-0 overflow-auto border-border pr-0 md:h-full md:max-h-none md:w-1/2 md:border-r md:pr-2">
              {groups.map((g) => (
                <li key={g.key} className="mb-2">
                  <div className="px-1 py-1 text-[length:var(--text-xs)] font-medium uppercase tracking-wide text-fg-dim">
                    {t(`template.scope.${g.key}`)}
                  </div>
                  {g.items.map((tpl: TemplateSummary) => (
                    <button
                      key={tpl.id}
                      type="button"
                      ref={selected === tpl.id ? selectedRef : undefined}
                      data-testid="template-picker-item"
                      data-selected={selected === tpl.id ? "true" : undefined}
                      onClick={() => setSelected(tpl.id)}
                      onDoubleClick={() => onPick(tpl.id)}
                      className={`flex w-full flex-col items-start gap-0.5 rounded px-2 py-1.5 text-left outline-none hover:bg-panel-2 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${selected === tpl.id ? "bg-panel-2" : ""}`}
                    >
                      <span className="min-w-0 truncate font-medium">{tpl.name}</span>
                    </button>
                  ))}
                </li>
              ))}
            </ul>
            {/* Right: the template body. The pane clips, and the CodeMirror scroller inside scrolls. */}

            <div className="flex min-h-0 w-full min-w-0 flex-1 flex-col md:w-1/2">
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded border border-border" data-testid="template-picker-preview">
                {!selected ? (
                  <p className="p-3 text-fg-dim">{t("templatePicker.selectPrompt")}</p>
                ) : body.isError ? (
                  // A failed fetch leaves `isLoading` false and `data` undefined, so check isError first
                  // or this would stay on "Loading…".
                  <LoadFailed testId="template-picker-preview-failed" onRetry={() => { void body.refetch(); }} />
                ) : bodyLoading ? (
                  showPreviewSkeleton && <div className="p-3"><ProseSkeleton testid="template-picker-preview-skeleton" /></div>
                ) : (
                  <TemplateBodyPreview body={body.data!.body} templateId={selected} testid="template-picker-preview-body" />
                )}
              </div>
              <div className="mt-3 flex justify-end">
                <Button variant="primary" type="button" disabled={!selected} data-testid="template-picker-use" onClick={() => selected && onPick(selected)}>
                  {t("templatePicker.use")}
                </Button>
              </div>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
