import * as React from "react"
import { CheckIcon } from "lucide-react"
import { Checkbox as CheckboxPrimitive } from "radix-ui"

import { cn } from "@/lib/utils"

// shadcn checkbox over Radix (role="checkbox" + aria-checked).
function Checkbox({
  className,
  ...props
}: React.ComponentProps<typeof CheckboxPrimitive.Root>) {
  return (
    <CheckboxPrimitive.Root
      data-slot="checkbox"
      className={cn(
        // An inset ring instead of a border keeps the padding box equal to the border box.
        "peer shadow-[inset_0_0_0_1px_var(--border)] data-[state=checked]:bg-primary data-[state=checked]:text-primary-foreground data-[state=checked]:shadow-[inset_0_0_0_1px_var(--accent)] focus-visible:ring-ring/50 relative size-4 shrink-0 rounded-[4px] transition-[color,box-shadow,background-color] outline-none focus-visible:ring-[3px] disabled:cursor-not-allowed disabled:opacity-50",
        className
      )}
      {...props}
    >
      {/* The glyph fills the box (inset-0) so both round to the same device pixels. A centred 14px
          icon drifts at fractional zoom. */}
      <CheckboxPrimitive.Indicator
        data-slot="checkbox-indicator"
        className="absolute inset-0 text-current transition-none"
      >
        <CheckIcon className="size-full" />
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  )
}

export { Checkbox }
