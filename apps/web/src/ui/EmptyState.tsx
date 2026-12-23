import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { cn } from "../lib/utils";

// "Nothing here (yet)": a muted icon, one sentence, and at most one action. `page` fills a pane
// (centred, like LoadFailed's page variant). `compact` fits a narrow column such as the sidebar.
export function EmptyState({
  icon: Icon,
  message,
  action,
  size = "page",
  className,
  messageTestId,
  "data-testid": testId,
}: {
  icon: LucideIcon;
  message: ReactNode;
  /** The single action (a small Button). Omit when the viewer cannot act. */
  action?: ReactNode;
  size?: "page" | "compact";
  className?: string;
  /** Test id for the sentence itself. */
  messageTestId?: string;
  "data-testid"?: string;
}) {
  const page = size === "page";
  return (
    <div
      className={cn(
        "flex flex-col items-center text-center",
        page ? "min-h-[16rem] justify-center gap-3 px-4 py-8" : "gap-2 px-3 py-6",
        className,
      )}
      data-testid={testId}
    >
      <Icon size={page ? 32 : 20} strokeWidth={1.5} className="text-fg-dim opacity-60" aria-hidden="true" />
      <p className={cn("m-0 text-fg-dim", page && "max-w-[32rem] text-sm")} data-testid={messageTestId}>
        {message}
      </p>
      {action}
    </div>
  );
}
