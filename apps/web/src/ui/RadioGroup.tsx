import { useRef, type ReactNode } from "react";
import { RadioGroup as RadioGroupRoot, RadioGroupChoice } from "../components/ui/radio-group";
import { cn } from "@/lib/utils";

export interface RadioOption {
  value: string;
  label: ReactNode;
  /** An optional leading glyph shown before the label in every variant. */
  icon?: ReactNode;
  /** Card variant only: a one-line explanation under the label. */
  description?: ReactNode;
  /** Tooltip for an option whose label is visually hidden (an icon-only segment). Uses the in-house
   *  tooltip. */
  tip?: string;
  disabled?: boolean;
}

// The DS single-select, in three looks:
//   - segmented: 2–4 short options in a row (theme, TOC depth, capability);
//   - list: longer vertical options (keymap, display mode, font);
//   - card: options with a description line (enrollment policy, visibility).
// Radix provides radiogroup semantics and arrow-key roving focus. The segmented variant marks the
// selection with the accent fill. list and card keep a dot, since their rows are not filled.
//
// Arrow keys are tracked in the capture phase: Radix checks an item on focus only when it sees an arrow
// key down, and on the first press its own listener has not run yet, so the first press would move
// focus without selecting. Option testids are `${testId}-${value}` as in Select, and the root has none.
export function RadioGroup({
  value, onChange, options, variant = "list", ariaLabel, testId, disabled, className, optionClassName,
}: {
  value: string;
  onChange: (value: string) => void;
  options: RadioOption[];
  variant?: "segmented" | "list" | "card";
  ariaLabel?: string;
  testId?: string;
  disabled?: boolean;
  className?: string;
  /** Per-surface geometry for each segment (`className` only reaches the container), e.g. the
   *  display-mode pill's 28x28 circles. */
  optionClassName?: string;
}) {
  const optId = (v: string) => (testId ? `${testId}-${v}` : undefined);
  // Radix leaves every item at tabIndex -1 until one is focused, so the group would be unreachable by
  // Tab. The checked item (or the first enabled one when none matches the value) is the tab stop from
  // the first paint. Radix spreads our props after its own tabIndex, so roving still works.
  const hasChecked = options.some((o) => o.value === value);
  const firstEnabled = options.find((o) => !o.disabled)?.value;
  const tabIndexOf = (v: string) => (v === value || (!hasChecked && v === firstEnabled) ? 0 : -1);
  // True while an arrow key is being handled: set in the capture phase, before Radix moves focus.
  const arrowKey = useRef(false);
  const rootKeys = {
    // Cleared by any other key or a pointer press. keyup will not do: Radix moves focus in an effect after
    // re-rendering, which for a fast press happens after keyup.
    onKeyDownCapture: (e: { key: string }) => { arrowKey.current = e.key.startsWith("Arrow"); },
    onPointerDownCapture: () => { arrowKey.current = false; },
  };
  const selectOnArrowFocus = (o: RadioOption) => () => {
    if (!arrowKey.current) return;
    arrowKey.current = false; // consumed by the focus it caused
    if (!disabled && !o.disabled && o.value !== value) onChange(o.value);
  };
  if (variant === "segmented") {
    return (
      <RadioGroupRoot
        value={value}
        onValueChange={(v) => { if (v) onChange(v); }}
        disabled={disabled}
        aria-label={ariaLabel}
        orientation="horizontal"
        {...rootKeys}
        className={cn("inline-flex w-fit gap-0.5 rounded-md border border-border bg-panel p-0.5", className)}
      >
        {options.map((o) => (
          <RadioGroupChoice
            key={o.value}
            value={o.value}
            disabled={o.disabled}
            data-testid={optId(o.value)}
            data-tip={o.tip}
            onFocus={selectOnArrowFocus(o)}
            tabIndex={tabIndexOf(o.value)}
            className={cn(
              "group inline-flex cursor-pointer items-center gap-1.5 rounded-[5px] px-3 py-1.5 text-sm text-fg-dim outline-none transition-colors duration-[120ms] hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:bg-primary data-[state=checked]:font-medium data-[state=checked]:text-primary-foreground",
              optionClassName,
            )}
          >
            {o.icon != null && <span aria-hidden className="flex-none [&_svg]:size-3.5">{o.icon}</span>}
            {o.label}
          </RadioGroupChoice>
        ))}
      </RadioGroupRoot>
    );
  }
  // list / card: the whole bordered row is the radio, and a leading circle holds the dot.
  return (
    <RadioGroupRoot
      value={value}
      onValueChange={(v) => { if (v) onChange(v); }}
      disabled={disabled}
      aria-label={ariaLabel}
      {...rootKeys}
      className={cn("flex flex-col gap-2", className)}
    >
      {options.map((o) => (
        <RadioGroupChoice
          key={o.value}
          value={o.value}
          disabled={o.disabled}
          data-testid={optId(o.value)}
          onFocus={selectOnArrowFocus(o)}
          tabIndex={tabIndexOf(o.value)}
          className="group flex cursor-pointer items-start gap-2.5 rounded-md border border-border p-2.5 text-left outline-none transition-colors duration-[120ms] hover:bg-panel focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:border-primary data-[state=checked]:bg-panel"
        >
          {/* The ring paints its own dot (radial gradient, faded in via --wks-dot in ds-controls.css).
              A child element would round to device pixels separately and sit off-centre at 125%/150%
              zoom. Do not animate it with a transform, which defeats pixel snapping. */}

          <span
            aria-hidden
            className="wks-radio-ring mt-0.5 size-4 flex-none rounded-full"
          />
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5 text-sm text-foreground">{o.icon != null && <span aria-hidden className="flex-none text-fg-dim [&_svg]:size-4">{o.icon}</span>}{o.label}</span>
            {variant === "card" && o.description != null && (
              <span className="block text-xs text-fg-dim">{o.description}</span>
            )}
          </span>
        </RadioGroupChoice>
      ))}
    </RadioGroupRoot>
  );
}
