import type { ComponentType, ReactNode } from "react";
import { cn } from "../lib/utils";

// The heading of a section inside a settings pane (the pane title is `SettingsPane`'s): heading,
// optional explanation, and the gap below them, so every section looks the same. `className` is for
// placement only. `action` is a right-aligned slot, and `headingId` lets a wrapping
// `<section aria-labelledby>` use the heading as its name. The prop is `heading` (`title` would
// trigger the native tooltip).
export function SectionHeader({
  heading,
  description,
  icon: Icon,
  tone = "default",
  className,
  descriptionTestId,
  headingId,
  action,
}: {
  heading: ReactNode;
  description?: ReactNode;
  icon?: ComponentType<{ size?: number | string; className?: string; "aria-hidden"?: boolean }>;
  /** `danger` for a section whose controls destroy something (a space's delete). */
  tone?: "default" | "danger";
  className?: string;
  descriptionTestId?: string;
  headingId?: string;
  action?: ReactNode;
}) {
  const text = (
    <>
      <h3
        id={headingId}
        className={cn(
          "m-0 flex items-center gap-2 text-sm font-semibold",
          tone === "danger" ? "text-[var(--danger)]" : "text-foreground",
        )}
      >
        {Icon && <Icon size={14} aria-hidden className="flex-none text-fg-dim" />}
        {heading}
      </h3>
      {description !== undefined && (
        <p className="mb-0 mt-1 text-sm text-fg-dim" data-testid={descriptionTestId}>{description}</p>
      )}
    </>
  );
  if (action === undefined) return <header className={cn("mb-3", className)}>{text}</header>;
  // On a phone the action drops below the explanation so it is not squeezed into a narrow column.
  return (
    <header className={cn("mb-3 flex flex-col items-start gap-2 sm:flex-row sm:justify-between sm:gap-3", className)}>
      <div className="min-w-0">{text}</div>
      <div className="flex flex-none items-center gap-2">{action}</div>
    </header>
  );
}
