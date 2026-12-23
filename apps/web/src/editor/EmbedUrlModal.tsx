import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "../components/ui/dialog";
import { Input } from "../ui/Input";
import { Button } from "../ui/Button";
import { useEmbedProviders } from "../data/queries";
import { isAllowlistedEmbed } from "./macros/embed";

// URL dialog for `:::embed-external`. Warns when the host isn't allowlisted (the embed renders as a
// link). The render path enforces the allowlist.
export function EmbedUrlModal({ open, current, onSubmit }: { open: boolean; current: string; onSubmit: (url: string | null) => void }) {
  const { t } = useTranslation();
  const [url, setUrl] = useState(current);
  useEffect(() => { if (open) setUrl(current); }, [open, current]);
  const providers = useEmbedProviders();
  const allow = providers.data?.providers ?? [];
  const trimmed = url.trim();
  // Same check as the render guard.
  const willDegrade = trimmed !== "" && !isAllowlistedEmbed(trimmed, allow);
  const submit = (u: string | null) => onSubmit(u);

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) submit(null); }}>
      <DialogContent position="top">
        <DialogHeader><DialogTitle>{t("embedUrl.title")}</DialogTitle></DialogHeader>
        {/* A real label: the placeholder disappears once text is entered. */}
        <label className="flex flex-col gap-1 text-xs text-fg-dim">
          {t("embedUrl.title")}
          <Input
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://www.youtube.com/embed/…"
            data-testid="embed-url-input"
            autoFocus
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); submit(trimmed || null); } }}
          />
        </label>
        {willDegrade && <p className="mt-2 text-xs text-fg-dim" data-testid="embed-url-warning">{t("embedUrl.degradeWarning")}</p>}
        <DialogFooter>
          <Button variant="default" size="sm" onClick={() => submit(null)} data-testid="embed-url-cancel">{t("common.cancel")}</Button>
          <Button variant="primary" size="sm" onClick={() => submit(trimmed || null)} data-testid="embed-url-save">{t("common.save")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
