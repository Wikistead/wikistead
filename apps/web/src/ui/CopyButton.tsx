import { Copy } from "lucide-react";
import { useTranslation } from "react-i18next";
import { IconButton } from "./Button";
import { copyText } from "./clipboard";

// The shared copy button: copies and toasts the outcome. Callers copying a link pass
// `copiedMessage`.
export function CopyButton({ value, testId, label, copiedMessage }: { value: string; testId?: string; label?: string; copiedMessage?: string }) {
  const { t } = useTranslation();
  const tip = label ?? t("adminApi.copy");
  return (
    <IconButton
      aria-label={tip}
      data-tip={tip}
      data-testid={testId}
      onClick={() => { void copyText(value, { success: copiedMessage ?? t("toast.copiedText") }); }}
    >
      <Copy size={14} />
    </IconButton>
  );
}
