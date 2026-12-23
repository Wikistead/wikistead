import type { ButtonHTMLAttributes, ReactNode } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "../lib/utils";
import { useControlScale } from "./FormRow";

// Shared button (Tailwind/cva). Variants: default/primary/ghost/danger/dangerGhost · sm/md. Colours come
// from @theme tokens, so light/dark and the tenant accent apply. `type` defaults to "button" rather
// than the browser's "submit".
export const buttonVariants = cva(
  "inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md border leading-none select-none cursor-pointer transition-[color,background-color,border-color,box-shadow,transform] duration-[120ms] ease-[cubic-bezier(0.2,0,0,1)] active:translate-y-[0.5px] disabled:opacity-50 disabled:cursor-default focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
  {
    variants: {
      variant: {
        // Raised surface with a hairline shadow. Fills are per-theme tokens (--button-bg/-hover) rather
        // than `dark:` utilities, which only match an explicit data-theme="dark". The hover must differ
        // from --panel, the dialog and sidebar background.
        default: "bg-[var(--button-bg)] border-border text-foreground shadow-sm hover:bg-[var(--button-bg-hover)] hover:border-[color-mix(in_srgb,var(--border)_70%,var(--fg))]",
        primary: "bg-primary border-primary text-primary-foreground font-semibold hover:bg-[color-mix(in_srgb,var(--accent)_88%,black)] hover:shadow-sm",
        ghost: "bg-transparent border-transparent text-fg-dim hover:bg-panel-2 hover:text-foreground",
        danger: "bg-destructive border-destructive text-destructive-foreground font-semibold hover:bg-[color-mix(in_srgb,var(--danger)_85%,black)]",
        dangerGhost: "bg-transparent border-border text-destructive hover:bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] hover:border-destructive",
      },
      // Explicit heights matching Select and Input (h-8/h-9), so rows mixing them line up.
      size: {
        md: "h-9 text-sm px-3",
        sm: "h-8 text-xs px-[9px]",
      },
    },
    defaultVariants: { variant: "default", size: "md" },
  },
);

type ButtonVariants = VariantProps<typeof buttonVariants>;

export function Button({
  variant,
  size,
  className,
  type = "button",
  children,
  ...rest
}: ButtonVariants & ButtonHTMLAttributes<HTMLButtonElement>) {
  // Inside a FormRow the row's scale applies. An explicit `size` wins, and otherwise `md`.
  const resolved = useControlScale(size, "md");
  return (
    <button type={type} className={cn(buttonVariants({ variant, size: resolved }), className)} {...rest}>
      {children as ReactNode}
    </button>
  );
}

// Icon-only button (square, ghost). aria-label is required for accessibility.
// `variant="danger"` is the shared destructive-icon style: red at rest (not only on hover), with a
// danger-tinted hover.
export function IconButton({
  className,
  type = "button",
  variant = "default",
  children,
  ...rest
}: { "aria-label": string; variant?: "default" | "danger" } & ButtonHTMLAttributes<HTMLButtonElement>) {
  // A square matching the row's scale, `sm` (32px) outside a form row.
  const scale = useControlScale(undefined, "sm");
  return (
    <button
      type={type}
      className={cn(
        // Sized by scale so it lines up with Select and Input. A caller's class still wins via `cn`
        // (e.g. the round page-chrome buttons at h-9 w-9).
        "inline-flex items-center justify-center rounded-md border border-transparent bg-transparent leading-none cursor-pointer transition-colors duration-[120ms] ease-[cubic-bezier(0.2,0,0,1)] disabled:opacity-50 disabled:cursor-default focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
        scale === "sm" ? "size-8" : "size-9",
        variant === "danger"
          ? "text-destructive hover:bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] hover:text-destructive"
          : "text-fg-dim hover:bg-panel-2 hover:text-foreground",
        className,
      )}
      {...rest}
    >
      {children as ReactNode}
    </button>
  );
}
