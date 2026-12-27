import { useTranslation } from "react-i18next";
import { Button } from "./Button";
import { ACTION_ICONS } from "../components/ui/action-icons";

// A list that could not be fetched is not an empty list. On access lists (share links, permissions)
// "nobody" after a failed request would be misleading.
//
// The wording names no resource, so it cannot reveal one, and always offers a retry. "page" centres it
// like the route loading state; "inline" (default) suits panels, tabs and dialogs.
// A search outage is the exception: it says so, because the pages themselves still work.
export function LoadFailed({
  onRetry,
  error,
  testId = "load-failed",
  variant = "inline",
}: {
  onRetry?: () => void;
  /** The request's error. Only a search outage changes the wording. */
  error?: unknown;
  testId?: string;
  variant?: "inline" | "page";
}) {
  const { t } = useTranslation();
  const message = t((error as { code?: unknown } | null | undefined)?.code === "search_unavailable" ? "errors.searchUnavailable" : "common.loadFailed");
  if (variant === "page") {
    return (
      <div
        className="flex min-h-[16rem] flex-col items-center justify-center gap-2 py-8 text-center"
        data-testid={testId}
      >
        <span className="text-sm text-fg-dim">{message}</span>
        {onRetry && (
          <Button size="sm" variant="default" data-testid={`${testId}-retry`} onClick={onRetry}>
            <ACTION_ICONS.retry size={13} aria-hidden /> {t("common.loadRetry")}
          </Button>
        )}
      </div>
    );
  }
  return (
    <div className="flex flex-col items-start gap-1.5 py-2" data-testid={testId}>
      <span className="text-sm text-fg-dim">{message}</span>
      {onRetry && (
        <Button size="sm" variant="ghost" data-testid={`${testId}-retry`} onClick={onRetry}>
          <ACTION_ICONS.retry size={13} aria-hidden /> {t("common.loadRetry")}
        </Button>
      )}
    </div>
  );
}
