import * as React from "react"
import { Tabs as TabsPrimitive } from "radix-ui"

import { cn } from "@/lib/utils"

// Tabs over Radix (tab/tabpanel roles, arrow-key focus). The strip scrolls sideways instead of
// wrapping, which would take height from the panel on phones.
function Tabs({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.Root>) {
  return <TabsPrimitive.Root data-slot="tabs" className={cn("flex min-h-0 flex-1 flex-col", className)} {...props} />
}

// `overflow-x-auto` also makes overflow-y auto, so the divider lives on a wrapper and the scroller
// carries `-mb-px` to keep the active underline over it without a vertical scrollbar.
function TabsList({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.List>) {
  return (
    <div data-slot="tabs-list-frame" className="flex-none border-b border-border">
      <TabsPrimitive.List
        data-slot="tabs-list"
        className={cn("-mb-px flex gap-1 overflow-x-auto overflow-y-hidden", className)}
        {...props}
      />
    </div>
  )
}

function TabsTrigger({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.Trigger>) {
  return (
    <TabsPrimitive.Trigger
      data-slot="tabs-trigger"
      className={cn(
        "flex flex-none items-center gap-1.5 whitespace-nowrap border-b-2 border-transparent px-3 py-2 text-sm text-fg-dim transition-colors",
        "hover:text-foreground focus-visible:ring-ring/50 focus-visible:outline-none focus-visible:ring-[3px]",
        "data-[state=active]:border-[var(--accent)] data-[state=active]:text-foreground data-[state=active]:font-medium",
        "disabled:cursor-not-allowed disabled:opacity-50",
        className,
      )}
      {...props}
    />
  )
}

// The panel is the scroller, so the header, tab strip and Close stay put. Only the active panel mounts.
// `overflow-y-auto` also clips the x-axis, so px-1 keeps focus rings at the edges visible.
function TabsContent({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.Content>) {
  return (
    <TabsPrimitive.Content
      data-slot="tabs-content"
      className={cn(
        // Same focus ring as TabsTrigger.
        "min-h-0 flex-1 overflow-y-auto px-1 pb-2 pt-3 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50",
        className,
      )}
      {...props}
    />
  )
}

export { Tabs, TabsList, TabsTrigger, TabsContent }
