import { useId, type ComponentType, type ReactNode } from "react";
import { cn } from "../lib/utils";
import { SectionHeader } from "./SectionHeader";

// One section of a settings pane, labelled by its `SectionHeader`. A section that follows another gets
// a rule and gap via a sibling selector (`first:` would not match, as the pane title is first).
export function SettingsSection({
  heading,
  description,
  icon,
  tone,
  action,
  className,
  testId,
  children,
}: {
  heading: ReactNode;
  description?: ReactNode;
  icon?: ComponentType<{ size?: number | string; className?: string; "aria-hidden"?: boolean }>;
  /** `danger` for a section whose controls destroy something. */
  tone?: "default" | "danger";
  /** Right-aligned control beside the heading (e.g. an "Invite" button). */
  action?: ReactNode;
  /** Placement only. The section's own look is not adjustable. */
  className?: string;
  testId?: string;
  children?: ReactNode;
}) {
  const headingId = useId();
  return (
    <section
      data-settings-section=""
      aria-labelledby={headingId}
      data-testid={testId}
      // A section with nothing under the header (a notice-only section) drops the header's bottom
      // margin so it does not stack on the next section's gap.
      className={cn(SETTINGS_SECTION_GAP, "[&>header:last-child]:mb-0", className)}
    >
      <SectionHeader heading={heading} description={description} icon={icon} tone={tone}
        action={action} headingId={headingId} />
      {children}
    </section>
  );
}

/** The rule and gap above a section that follows another section. Exported for the test. */
export const SETTINGS_SECTION_GAP =
  "[[data-settings-section]+&]:mt-8 [[data-settings-section]+&]:border-t [[data-settings-section]+&]:border-border [[data-settings-section]+&]:pt-6";
