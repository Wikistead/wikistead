import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { RadioGroup } from "../ui/RadioGroup";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "../components/ui/dialog";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { notify } from "../ui/toast";
import { useSaveTemplate, type TemplateScope } from "../data/queries";
import { problemToast } from "../data/problem-message";

// "Save as template": saves this page's published content as a template. A shared scope (space or tenant)
// warns that the content becomes visible to that audience. The server checks access and writes tuples.
const SCOPES: TemplateScope[] = ["personal", "space", "tenant"];

export function SaveTemplateDialog({
  open, pageId, spaceId, defaultName, onClose,
}: { open: boolean; pageId: string | null; spaceId: string | null; defaultName: string; onClose: () => void }) {
  const { t } = useTranslation();
  const save = useSaveTemplate();
  const [name, setName] = useState(defaultName);
  const [scope, setScope] = useState<TemplateScope>("personal");

  // Reset the form each time the dialog opens (the default name follows the current page title).
  useEffect(() => { if (open) { setName(defaultName); setScope("personal"); } }, [open, defaultName]);

  const submit = () => {
    if (!pageId || !name.trim() || save.isPending) return;
    save.mutate(
      { fromPageId: pageId, name: name.trim(), scope, spaceId: scope === "space" ? spaceId : null },
      {
        onSuccess: () => { notify.success(t("template.saved", { name: name.trim() })); onClose(); },
        onError: problemToast(t, "template.saveFailed"),
      },
    );
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent data-testid="save-template-dialog" className="sm:max-w-[440px]">
        <DialogHeader>
          <DialogTitle>{t("template.saveTitle")}</DialogTitle>
          <DialogDescription>{t("template.saveDesc")}</DialogDescription>
        </DialogHeader>
        <form onSubmit={(e) => { e.preventDefault(); submit(); }} className="flex flex-col gap-3">
          <Input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t("template.namePlaceholder")}
            data-testid="template-name"
          />
          {/* Card radio group, since each option has a description. */}
          <RadioGroup
            variant="card"
            value={scope}
            onChange={(v) => setScope(v as (typeof SCOPES)[number])}
            ariaLabel={t("template.scopeLabel")}
            testId="template-scope"
            options={SCOPES.map((s) => ({
              value: s,
              label: t(`template.scope.${s}`),
              description: t(`template.scopeHint.${s}`),
            }))}
          />
          {scope !== "personal" && (
            <p
              data-testid="template-scope-warning"
              className="rounded-md border border-[color-mix(in_srgb,var(--callout-warning)_45%,transparent)] bg-[color-mix(in_srgb,var(--callout-warning)_10%,transparent)] px-3 py-2 text-[length:var(--text-ui)] text-foreground"
            >
              {t(`template.warning.${scope}`)}
            </p>
          )}
          <DialogFooter className="mt-1">
            <Button variant="default" type="button" onClick={onClose}>{t("common.cancel")}</Button>
            <Button variant="primary" type="submit" data-testid="save-template-submit" disabled={!name.trim() || save.isPending}>
              {t("template.saveAction")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
