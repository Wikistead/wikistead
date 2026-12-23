import type { HTMLAttributes } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "../lib/utils";

// A small outlined status label (a key's scope, a domain's state, "draft", "soon"). The border colour
// is mixed into the neutral border so it reads as a tint, while the text carries the full colour.
const badgeVariants = cva(
  "inline-flex flex-none items-center justify-center whitespace-nowrap rounded-full border px-2 py-px text-[length:var(--text-xs)] leading-4",
  {
    variants: {
      tone: {
        neutral: "border-border text-fg-dim",
        accent: "border-[color-mix(in_srgb,var(--accent)_50%,var(--border))] text-[var(--accent)]",
        danger: "border-[color-mix(in_srgb,var(--danger)_50%,var(--border))] text-[var(--danger)]",
      },
      // Uppercase labels need a touch of tracking to stay legible at 11px. Mixed-case ones do not.
      uppercase: {
        true: "uppercase tracking-[0.03em]",
        false: "",
      },
    },
    defaultVariants: { tone: "neutral", uppercase: false },
  },
);

export type BadgeTone = NonNullable<VariantProps<typeof badgeVariants>["tone"]>;

export function Badge({
  tone,
  uppercase,
  className,
  ...rest
}: HTMLAttributes<HTMLSpanElement> & VariantProps<typeof badgeVariants>) {
  return <span className={cn(badgeVariants({ tone, uppercase }), className)} {...rest} />;
}
