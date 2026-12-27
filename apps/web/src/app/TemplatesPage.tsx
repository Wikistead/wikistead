import { useState } from "react";
import { ListBox } from "../ui/list-rows";
import { useTranslation } from "react-i18next";
import { ListState } from "../ui/ListState";
import { Eye, FileStack, Pencil, Trash2, X } from "lucide-react";
import { TemplateBodyPreview } from "../editor/TemplateBodyPreview";
import { useTemplates, useTemplateBody, useRenameTemplate, useDeleteTemplate, type TemplateSummary } from "../data/queries";
import { RenameDialog, ConfirmDialog } from "../ui/dialogs";
import { notify } from "../ui/toast";
import { MemberPageLayout } from "./MemberPageLayout";
import { problemToast } from "../data/problem-message";
import { LoadingRows } from "../ui/Skeleton";

// The /templates page. The server filters the list and re-checks rename and delete. `canManage` only
// hides the actions.
export function TemplatesRoute() {
  const { t } = useTranslation();
  const { data, isLoading, isError, refetch } = useTemplates();
  const rename = useRenameTemplate();
  const del = useDeleteTemplate();
  const [renaming, setRenaming] = useState<TemplateSummary | null>(null);
  const [deleting, setDeleting] = useState<TemplateSummary | null>(null);
  const [previewing, setPreviewing] = useState<TemplateSummary | null>(null);

  return (
    <MemberPageLayout title={t("templates.title")} icon={FileStack} testId="templates-page">
      {/* ListState keeps a failed fetch from showing as "no templates". */}
      <ListState
        query={{ isLoading, isError, data, refetch }}
        fallback={[]}
        isEmpty={(rows) => rows.length === 0}
        loading={<LoadingRows rows={3} />}
        empty={<p className="text-fg-dim" data-testid="templates-empty">{t("templates.empty")}</p>}
        variant="page"
        testId="templates-failed"
      >
        {(rows) => (
        <ListBox>
          {/* Shared scroll box, so a long list scrolls inside it. */}
        <ul className="flex flex-col divide-y divide-border rounded-md border border-border">
            {rows.map((tpl) => (
              <li key={tpl.id} data-testid="template-row" className="flex items-center gap-2 px-3 py-2">
                <span
                  data-testid="template-scope-badge"
                  data-scope={tpl.scope}
                  className="flex-none rounded border border-border px-1.5 py-0.5 text-[length:var(--text-xs)] text-fg-dim"
                >
                  {t(`template.scope.${tpl.scope}`)}
                </span>
                <span className="min-w-0 flex-1 truncate" data-testid="template-name">{tpl.name}</span>
                <button type="button" className="flex-none rounded p-1 text-fg-dim hover:bg-panel-2 hover:text-foreground" data-tip={t("templates.preview")} data-testid="template-preview" onClick={() => setPreviewing(tpl)}>
                  <Eye size={14} />
                </button>
                {tpl.canManage && (
                  <>
                    <button type="button" className="flex-none rounded p-1 text-fg-dim hover:bg-panel-2 hover:text-foreground" data-tip={t("templates.rename")} data-testid="template-rename" onClick={() => setRenaming(tpl)}>
                      <Pencil size={14} />
                    </button>
                    {/* Always red, and the confirm dialog guards it. */}
                    <button type="button" className="flex-none rounded p-1 text-destructive hover:bg-[color-mix(in_srgb,var(--danger)_12%,transparent)]" data-tip={t("common.delete")} data-testid="template-delete" onClick={() => setDeleting(tpl)}>
                      <Trash2 size={14} />
                    </button>
                  </>
                )}
              </li>
            ))}
          </ul>
      </ListBox>
        )}
      </ListState>

      <RenameDialog
        open={renaming !== null}
        initial={renaming?.name ?? ""}
        title={t("templates.rename")}
        label={t("templates.name")}
        onClose={() => setRenaming(null)}
        onSubmit={(name) => {
          if (renaming) rename.mutate({ id: renaming.id, name }, { onSuccess: () => notify.success(t("templates.renamed")), onError: problemToast(t) });
          setRenaming(null);
        }}
      />
      <ConfirmDialog
        open={deleting !== null}
        title={t("templates.deleteTitle")}
        message={t("templates.deleteConfirm", { name: deleting?.name ?? "" })}
        confirmLabel={t("templates.delete")}
        onClose={() => setDeleting(null)}
        onConfirm={() => {
          if (deleting) del.mutate(deleting.id, { onSuccess: () => notify.success(t("templates.deleted")), onError: problemToast(t) });
          setDeleting(null);
        }}
      />
      {previewing && <TemplatePreview tpl={previewing} onClose={() => setPreviewing(null)} />}
    </MemberPageLayout>
  );
}

// Read-only preview of a template body, rendered with the editor's read-only view like a real page.
function TemplatePreview({ tpl, onClose }: { tpl: TemplateSummary; onClose: () => void }) {
  const { t } = useTranslation();
  const { data, isLoading } = useTemplateBody(tpl.id);
  return (
    <div className="mt-4 rounded-md border border-border" data-testid="template-preview-panel">
      <div className="flex items-center gap-2 border-b border-border px-3 py-2">
        <Eye size={14} className="text-fg-dim" />
        <span className="min-w-0 flex-1 truncate font-medium">{tpl.name}</span>
        <button type="button" className="flex-none rounded p-1 text-fg-dim hover:bg-panel-2 hover:text-foreground" data-tip={t("common.close")} data-testid="template-preview-close" onClick={onClose}>
          <X size={14} />
        </button>
      </div>
      <div className="flex h-[24rem] flex-col overflow-hidden">
        {isLoading || !data ? (
          <LoadingRows rows={3} className="p-3" />
        ) : (
          <TemplateBodyPreview body={data.body} templateId={tpl.id} testid="template-preview-body" />
        )}
      </div>
    </div>
  );
}
