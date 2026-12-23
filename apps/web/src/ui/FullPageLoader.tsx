// The page-level loading state, shared by page surfaces. Inline loading lines (dialogs, settings
// tabs, panels) keep their plain text instead.
//
// Uses the product mark instead of the tenant logo: the tenant is often not known yet at this point, and a
// custom logo would flash and swap. The text stays for screen readers (`role="status"`, polite).
import { useTranslation } from "react-i18next";
import { WikisteadMark } from "../app/BrandLockup";

export function FullPageLoader({ testId = "full-page-loader" }: { testId?: string } = {}) {
  const { t } = useTranslation();
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid={testId}
      className="flex min-h-[60dvh] w-full flex-col items-center justify-center gap-4 p-6"
    >
      {/* `text-fg-dim` on the wrapper: the mark strokes with `currentColor`, matching the text. */}

      <span className="flex flex-col items-center gap-4 text-fg-dim">
        <WikisteadMark className="wks-logo-draw block h-14 w-14 flex-none" testId={`${testId}-mark`} />
        <span className="text-sm">{t("common.loading")}</span>
      </span>
    </div>
  );
}
