import { Fragment, type ReactNode } from "react";
import { Check, ChevronDown } from "lucide-react";
import {
  DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator,
} from "../components/ui/dropdown-menu";
import { cn } from "../lib/utils";

// "Pick one of these, or act on the row" in one control: the permission menu on a share-dialog row
// (roles, then "Remove" after a separator) and the general-access picker. Unlike Radix Select, it can
// hold actions that are not values: choices are `menuitemradio` items with `aria-checked`, actions are
// plain menu items. Test ids follow `Select`: the trigger is `testId`, each choice `${testId}-${value}`.
export interface ChoiceMenuOption {
  value: string;
  label: string;
  icon?: ReactNode;
  /** One line under the label in the open list. */
  description?: string;
  disabled?: boolean;
  /** Why a disabled choice cannot be taken (the app's tooltip, never the native title). */
  hint?: string;
}

export interface ChoiceMenuAction {
  value: string;
  label: string;
  icon?: ReactNode;
  danger?: boolean;
  testId?: string;
}

export function ChoiceMenu({
  value, options, onChange, actions = [], onAction, ariaLabel, testId, disabled, size = "sm", look = "field", className, align = "end",
}: {
  value: string;
  options: readonly ChoiceMenuOption[];
  onChange: (value: string) => void;
  actions?: readonly ChoiceMenuAction[];
  onAction?: (value: string) => void;
  ariaLabel: string;
  testId: string;
  disabled?: boolean;
  size?: "sm" | "md";
  /** `field` is bordered like a Select. `ghost` is the flat look of a row's trailing control. */
  look?: "field" | "ghost";
  className?: string;
  align?: "start" | "end";
}) {
  const selected = options.find((o) => o.value === value);
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <button
          type="button"
          aria-label={ariaLabel}
          data-testid={testId}
          data-value={value}
          disabled={disabled}
          className={cn(
            "inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-md text-sm text-foreground outline-none transition-colors duration-[120ms] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:cursor-default disabled:opacity-50",
            size === "sm" ? "h-8 px-2" : "h-9 px-3",
            look === "field"
              ? "border border-input bg-transparent shadow-xs hover:bg-panel-2"
              : "border border-transparent bg-transparent text-fg-dim hover:bg-panel-2 hover:text-foreground",
            className,
          )}
        >
          {selected?.icon}
          <span className="min-w-0 truncate">{selected?.label ?? ""}</span>
          <ChevronDown size={14} aria-hidden className="shrink-0 opacity-60" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align} className="max-w-[min(360px,calc(100vw-32px))]" data-testid={`${testId}-menu`}>
        {options.map((o) => (
          <DropdownMenuItem
            key={o.value}
            role="menuitemradio"
            aria-checked={o.value === value}
            data-testid={`${testId}-${o.value}`}
            disabled={o.disabled}
            data-tip={o.hint}
            onSelect={() => { if (!o.disabled && o.value !== value) onChange(o.value); }}
            className="items-start"
          >
            {o.icon && <span className="mt-0.5 flex shrink-0">{o.icon}</span>}
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span>{o.label}</span>
              {o.description && <span className="whitespace-normal text-xs text-fg-dim">{o.description}</span>}
            </span>
            <Check size={14} aria-hidden className={cn("mt-0.5 shrink-0 text-[var(--accent)]", o.value === value ? "visible" : "invisible")} />
          </DropdownMenuItem>
        ))}
        {actions.map((a, i) => (
          <Fragment key={a.value}>
            {i === 0 && <DropdownMenuSeparator />}
            <DropdownMenuItem
              data-testid={a.testId ?? `${testId}-action-${a.value}`}
              variant={a.danger ? "destructive" : "default"}
              onSelect={() => onAction?.(a.value)}
            >
              {a.icon}
              {a.label}
            </DropdownMenuItem>
          </Fragment>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
