import { type ReactNode, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import { OneTimeSecret } from "./OneTimeSecret";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "../components/ui/dialog";
import { Button } from "./Button";
import { Input } from "./Input";

// Rename/confirm flows on shadcn Dialog (Radix: focus trap, ESC, aria, overlay).
// Controlled via `open`. testids are preserved for e2e.

export function RenameDialog({
  open,
  initial,
  onClose,
  onSubmit,
  title,
  label,
  submitLabel,
  submitting = false,
}: {
  open: boolean;
  initial: string;
  onClose: () => void;
  onSubmit: (value: string) => void;
  // The dialog stays open while submitting, so the button must not fire the mutation twice.
  submitting?: boolean;
  // Overrides so this serves both rename and create flows (default: page rename).
  title?: string;
  label?: string;
  submitLabel?: string;
}) {
  const { t } = useTranslation();
  const [value, setValue] = useState(initial);
  useEffect(() => {
    if (open) setValue(initial);
  }, [open, initial]);

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent data-testid="rename-dialog" size="sm">
        <DialogHeader>
          <DialogTitle>{title ?? t("dialogs.renamePageTitle")}</DialogTitle>
        </DialogHeader>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const v = value.trim();
            if (v && !submitting) onSubmit(v);
          }}
        >
          <Input
            value={value}
            autoFocus
            aria-label={label ?? t("dialogs.pageTitleLabel")}
            onChange={(e) => setValue(e.target.value)}
          />
          <DialogFooter className="mt-4">
            <Button variant="default" type="button" onClick={onClose}>
              {t("common.cancel")}
            </Button>
            <Button variant="primary" type="submit" disabled={submitting}>
              {submitLabel ?? t("common.save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function ConfirmDialog({
  open,
  message,
  onClose,
  onConfirm,
  title,
  confirmLabel,
  tone = "danger",
  confirmTestId = "confirm-delete",
  stacked = false,
  warning,
  typedConfirmText,
  typedConfirmLabel,
  pending,
}: {
  open: boolean;
  message: string;
  onClose: () => void;
  onConfirm: () => void;
  // Optional extra content between the message and the buttons (e.g. a backlink warning on delete).
  warning?: ReactNode;
  // Both required: the title asks the question and the button names the action as a verb ("Move to
  // trash", "Revoke"), so the user can answer from the button alone.
  title: string;
  confirmLabel: string;
  // "danger" (default) only when the action destroys or removes something, and otherwise "primary".
  tone?: "danger" | "primary";
  confirmTestId?: string;
  // When shown over another dialog, raise the overlay and content above it (default z-50).
  stacked?: boolean;
  // Typed confirmation for irreversible actions: the button stays disabled until the user types this
  // text (e.g. the page title). Resets on open.
  typedConfirmText?: string;
  typedConfirmLabel?: string;
  // For callers that keep the dialog open during their mutation: pass `isPending` to disable the
  // button and show a spinner.
  pending?: boolean;
}) {
  const { t } = useTranslation();
  const [typed, setTyped] = useState("");
  useEffect(() => { if (open) setTyped(""); }, [open]);
  const typedOk = !typedConfirmText || typed === typedConfirmText;
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent data-testid="confirm-dialog"
        size="sm" className={stacked ? "z-[60]" : undefined}
        overlayClassName={stacked ? "z-[60]" : undefined}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {/* Messages may include unbreakable strings (a sub, token, URL). `anywhere` wraps them
              while ordinary prose still breaks at spaces. */}

          <DialogDescription data-testid="confirm-message" className="[overflow-wrap:anywhere]">{message}</DialogDescription>
        </DialogHeader>
        {warning}
        {typedConfirmText != null && (
          <div className="mt-2 flex flex-col gap-1.5">
            <span className="text-sm text-fg-dim">{typedConfirmLabel ?? t("dialogs.typeToConfirm", { text: typedConfirmText })}</span>
            <Input value={typed} onChange={(e) => setTyped(e.target.value)} data-testid="typed-confirm-input" placeholder={typedConfirmText} />
          </div>
        )}
        <DialogFooter className="mt-4">
          <Button variant="default" type="button" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant={tone === "primary" ? "primary" : "danger"} type="button" data-testid={confirmTestId} disabled={!typedOk || pending} onClick={onConfirm}>
            {pending ? <Loader2 size={14} className="animate-spin" /> : confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// Shows a one-time secret from a row action (e.g. a password-setup link) in a modal, using the shared
// `OneTimeSecret` box. It can open before a secret exists: with `warn` and `actions` it shows those
// first, so viewing an invitation does not re-issue a link someone already holds.
export function SecretDialog({ open, title, secret, note, warn, actions, onClose, testId }: {
  open: boolean;
  /** What kind of secret this is (an invitation and a password link differ). */
  title: string;
  secret: string;
  note?: ReactNode;
  /** Shown while there is no secret yet: what pressing an action will do. */
  warn?: ReactNode;
  /** Ways to produce it, absent when the caller already has one. */
  actions?: ReactNode;
  onClose: () => void;
  testId?: string;
}) {
  const { t } = useTranslation();
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent data-testid={testId ? `${testId}-dialog` : "secret-dialog"} className="sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        {secret
          ? <OneTimeSecret value={secret} note={note} testId={testId} />
          : (
            <div className="flex flex-col gap-3">
              {warn && <p className="text-sm text-fg-dim" data-testid={testId ? `${testId}-warn` : undefined}>{warn}</p>}
              {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
            </div>
          )}
        <DialogFooter>
          <Button variant="primary" data-testid="secret-dialog-done" onClick={onClose}>{t("common.close")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
