import * as React from "react"
import { RadioGroup as RadioGroupPrimitive } from "radix-ui"

import { cn } from "@/lib/utils"

// shadcn radio-group over Radix. src/ui/RadioGroup.tsx builds the segmented / list / card looks on top.
function RadioGroup({
  className,
  ...props
}: React.ComponentProps<typeof RadioGroupPrimitive.Root>) {
  return (
    <RadioGroupPrimitive.Root data-slot="radio-group" className={cn("grid gap-2", className)} {...props} />
  )
}

function RadioGroupItem({
  className,
  ...props
}: React.ComponentProps<typeof RadioGroupPrimitive.Item>) {
  return (
    <RadioGroupPrimitive.Item
      data-slot="radio-group-item"
      className={cn(
        // The dot is painted as this element's background (wks-radio-ring, ds-controls.css): a child
        // dot rounds separately from the ring and sits low at fractional zoom.
        "wks-radio-ring focus-visible:ring-ring/50 aria-invalid:ring-destructive/20 aspect-square size-4 shrink-0 rounded-full outline-none focus-visible:ring-[3px] disabled:cursor-not-allowed disabled:opacity-50",
        className
      )}
      {...props}
    />
  )
}

// An item that renders its children instead of a circle, used for segmented / list / card rows.
function RadioGroupChoice({
  className,
  ...props
}: React.ComponentProps<typeof RadioGroupPrimitive.Item>) {
  return <RadioGroupPrimitive.Item data-slot="radio-group-choice" className={className} {...props} />
}

export { RadioGroup, RadioGroupItem, RadioGroupChoice }
