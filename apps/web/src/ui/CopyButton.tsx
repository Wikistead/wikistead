import { Copy } from "lucide-react";
import { useTranslation } from "react-i18next";
import { IconButton } from "./Button";
import { notify } from "./toast";

// The shared copy button: writes to the clipboard and toasts. Callers copying a link pass
// `copiedMessage`.
export function CopyButton({ value, testId, label, copiedMessage }: { value: string; testId?: string; label?: string; copiedMessage?: string }) {
  const { t } = useTranslation();
  const tip = label ?? t("adminApi.copy");
  return (
    <IconButton
      aria-label={tip}
      data-tip={tip}
      data-testid={testId}
      onClick={() => { navigator.clipboard?.writeText(value); notify.success(copiedMessage ?? t("toast.copiedText")); }}
    >
      <Copy size={14} />
    </IconButton>
  );
}
