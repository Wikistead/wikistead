import * as React from "react"
import { Tooltip as TooltipPrimitive } from "radix-ui"

import { cn } from "@/lib/utils"
import { PANEL_EDGE } from "@/ui/panel-placement"

// shadcn/Radix tooltip, used instead of the native `title`, which cannot be styled and does not show
// on keyboard focus. The open delay is shared with the DOM tooltip (tooltip-host.ts) and matches
// `--dur-base` (180ms).
export const TOOLTIP_DELAY_MS = 180

// The close grace. `hint-panel` re-exports it as `HINT_CLOSE_GRACE_MS`. It is defined here to avoid an
// import cycle.
export const TOOLTIP_CLOSE_GRACE_MS = 160

function TooltipProvider({
  delayDuration = TOOLTIP_DELAY_MS,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Provider>) {
  return (
    <TooltipPrimitive.Provider
      data-slot="tooltip-provider"
      delayDuration={delayDuration}
      // No grace between triggers: a lingering tooltip over the next control feels laggy.
      skipDelayDuration={0}
      {...props}
    />
  )
}

// Closing waits for the grace period so the pointer can cross from the trigger to the panel;
// re-entering cancels the close.
function TooltipRoot({ open, onOpenChange, ...props }: React.ComponentProps<typeof TooltipPrimitive.Root>) {
  const [shown, setShown] = React.useState(false)
  const closing = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  React.useEffect(() => () => { if (closing.current) clearTimeout(closing.current) }, [])

  // Only applies when uncontrolled. A caller passing `open` keeps control.
  const controlled = open !== undefined
  const change = (next: boolean) => {
    onOpenChange?.(next)
    if (controlled) return
    if (closing.current) { clearTimeout(closing.current); closing.current = null }
    if (next) setShown(true)
    else closing.current = setTimeout(() => { closing.current = null; setShown(false) }, TOOLTIP_CLOSE_GRACE_MS)
  }
  return <TooltipPrimitive.Root data-slot="tooltip" open={controlled ? open : shown} onOpenChange={change} {...props} />
}

function TooltipTrigger({ ...props }: React.ComponentProps<typeof TooltipPrimitive.Trigger>) {
  return <TooltipPrimitive.Trigger data-slot="tooltip-trigger" {...props} />
}

function TooltipContent({
  className,
  sideOffset = 6,
  children,
  portal = true,
  animated = true,
  // Radix's default edge padding is zero, so use the same margin as `panel-placement`.
  collisionPadding = PANEL_EDGE,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Content> & { portal?: boolean; animated?: boolean }) {
  // Inside an open Select, render in place: a modal Radix layer marks everything outside it
  // `aria-hidden`, which would hide a portalled tooltip from assistive tech.
  const Wrapper = portal ? TooltipPrimitive.Portal : React.Fragment
  return (
    <Wrapper>
      <TooltipPrimitive.Content
        data-slot="tooltip-content"
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={cn(
          "z-50 max-w-[min(22rem,90vw)] whitespace-normal break-words rounded-md border border-border bg-popover px-2 py-1 text-xs text-popover-foreground shadow-md",
          // tw-animate's enter/exit pair is used because `.wks-pop`'s `animation` shorthand would
          // override the exit animation Radix drives through `data-[state=closed]`.
          animated && "animate-in fade-in-0 zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 duration-[var(--dur-base)] ease-[var(--ease-out)]",
          className,
        )}
        {...props}
      >
        {children}
        <TooltipPrimitive.Arrow className="fill-popover" />
      </TooltipPrimitive.Content>
    </Wrapper>
  )
}

// Wraps a trigger with a tooltip. The tooltip only adds `aria-describedby`. It does not replace
// an `aria-label`.
export function Tooltip({
  content,
  children,
  side,
  align,
  portal,
  animated,
  ...props
}: {
  content: React.ReactNode
  children: React.ReactNode
  side?: React.ComponentProps<typeof TooltipPrimitive.Content>["side"]
  align?: React.ComponentProps<typeof TooltipPrimitive.Content>["align"]
  /** false inside another modal layer (an open Select). See TooltipContent */
  portal?: boolean
  /** false for a panel that should not animate */
  animated?: boolean
} & Omit<React.ComponentProps<typeof TooltipPrimitive.Root>, "children">) {
  if (content == null || content === "") return <>{children}</>
  return (
    <TooltipRoot {...props}>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side={side} align={align} portal={portal} animated={animated}>{content}</TooltipContent>
    </TooltipRoot>
  )
}

export { TooltipProvider, TooltipRoot, TooltipTrigger, TooltipContent }
