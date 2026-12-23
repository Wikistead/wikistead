import * as React from "react"
import { Switch as SwitchPrimitive } from "radix-ui"

import { cn } from "@/lib/utils"

// shadcn switch over Radix (role="switch" + aria-checked). The track paints its own knob
// (wks-switch, ds-controls.css) on whole-pixel geometry (36×20 track, 16px knob) so the two never
// round apart at fractional zoom.
function Switch({
  className,
  ...props
}: React.ComponentProps<typeof SwitchPrimitive.Root>) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      className={cn(
        "wks-switch peer data-[state=checked]:bg-primary data-[state=unchecked]:bg-[var(--panel-3)] focus-visible:ring-ring/50 inline-flex h-5 w-9 shrink-0 rounded-full shadow-xs outline-none focus-visible:ring-[3px] disabled:cursor-not-allowed disabled:opacity-50",
        className
      )}
      {...props}
    />
  )
}

export { Switch }
