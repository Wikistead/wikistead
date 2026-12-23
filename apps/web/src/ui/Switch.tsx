import type { ReactNode } from "react";
import { Switch as SwitchRoot } from "../components/ui/switch";
import { cn } from "@/lib/utils";

// The DS on/off control (role=switch with aria-checked, where the knob position is the non-colour cue). The
// bare control for custom layouts. SwitchRow is the common bordered label-and-hint row.
export function Switch({
  checked, onChange, disabled, testId, ariaLabel, className, id, ...rest
}: {
  checked: boolean;
  /** For a `<label htmlFor>`. */
  id?: string;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  testId?: string;
  ariaLabel?: string;
  className?: string;
} & Record<`data-${string}`, unknown>) {
  return (
    <SwitchRoot
      checked={checked}
      disabled={disabled}
      onCheckedChange={onChange}
      id={id}
      aria-label={ariaLabel}
      data-testid={testId}
      className={className}
      {...rest}
    />
  );
}

export function SwitchRow({
  checked, onChange, label, description, disabled, testId, rowTestId, className,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
  testId?: string;
  rowTestId?: string;
  className?: string;
}) {
  return (
    <label
      data-testid={rowTestId}
      className={cn("flex cursor-pointer items-start gap-2.5 rounded-md border border-border p-2.5 transition-colors duration-[120ms] hover:bg-panel", className)}
    >
      <Switch checked={checked} onChange={onChange} disabled={disabled} testId={testId} className="mt-0.5" />
      <span className="min-w-0 flex-1">
        <span className="block text-sm text-foreground">{label}</span>
        {description != null && <span className="block text-xs text-fg-dim">{description}</span>}
      </span>
    </label>
  );
}
