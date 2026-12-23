import { cloneElement, isValidElement, useId, type ReactElement, type ReactNode } from "react";
import { cn } from "../lib/utils";

// One labelled settings control: label, control, hint and error, wired with `aria-describedby` and
// `aria-invalid`, and errors are announced. Controls are capped at 480px except textareas or `fullWidth`.
// The control is an element that receives those props, or a render function.
export type SettingsFieldControlProps = {
  id: string;
  "aria-describedby"?: string;
  "aria-invalid"?: true;
};

export function SettingsField({
  label,
  hint,
  error,
  fullWidth = false,
  className,
  testId,
  children,
}: {
  label: ReactNode;
  /** Explanation shown below the control. */
  hint?: ReactNode;
  /** Validation message. When present the control is marked invalid and the message is announced. */
  error?: ReactNode;
  /** Let the control take the section's full width instead of the 480px cap. */
  fullWidth?: boolean;
  /** Placement only. */
  className?: string;
  testId?: string;
  children: ReactElement<Record<string, unknown>> | ((props: SettingsFieldControlProps) => ReactNode);
}) {
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const hasError = error !== undefined && error !== null && error !== false && error !== "";
  const own = [hint !== undefined ? hintId : null, hasError ? errorId : null].filter(Boolean).join(" ");

  let control: ReactNode;
  let uncapped = fullWidth;
  if (typeof children === "function") {
    control = children({
      id,
      ...(own ? { "aria-describedby": own } : {}),
      ...(hasError ? { "aria-invalid": true as const } : {}),
    });
  } else if (isValidElement(children)) {
    if (children.type === "textarea") uncapped = true;
    const existing = typeof children.props["aria-describedby"] === "string" ? children.props["aria-describedby"] : "";
    const describedBy = [existing, own].filter(Boolean).join(" ");
    control = cloneElement(children, {
      id,
      ...(describedBy ? { "aria-describedby": describedBy } : {}),
      ...(hasError ? { "aria-invalid": true } : {}),
    });
  } else {
    control = children;
  }

  return (
    <div data-settings-field="" data-testid={testId}
      className={cn("[[data-settings-field]+&]:mt-4", className)}>
      <label htmlFor={id} className="mb-1.5 block text-sm text-foreground">{label}</label>
      <div className={uncapped ? undefined : SETTINGS_FIELD_MAX_WIDTH}>{control}</div>
      {hint !== undefined && <p id={hintId} className="mb-0 mt-1 text-xs text-fg-dim">{hint}</p>}
      {hasError && (
        <p id={errorId} role="alert" className="mb-0 mt-1 text-xs text-destructive">{error}</p>
      )}
    </div>
  );
}

/** The cap on a control's width. Exported for the test. */
export const SETTINGS_FIELD_MAX_WIDTH = "max-w-[480px]";
