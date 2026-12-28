import * as React from "react"
import { XIcon } from "lucide-react"
import { useTranslation } from "react-i18next"
import { Dialog as DialogPrimitive } from "radix-ui"

import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"

// Dialog width scale, so dialogs of the same kind share a width:
//   sm = 400px  a confirm / rename / one-field prompt
//   md = 560px  a short form (a few fields, a picker with a list)
//   lg = 720px  a dense form or a two-column body
// Without a size the shadcn default (`sm:max-w-lg`, 512px) applies, and a caller's `sm:max-w-*` still
// wins. Set it on <Dialog> (via context) or on <DialogContent>.
export type DialogSize = "sm" | "md" | "lg"
const DIALOG_SIZE_CLASS: Record<DialogSize, string> = {
  sm: "sm:max-w-[400px]",
  md: "sm:max-w-[560px]",
  lg: "sm:max-w-[720px]",
}
const DialogSizeContext = React.createContext<DialogSize | undefined>(undefined)

function Dialog({
  size,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Root> & { size?: DialogSize }) {
  return (
    <DialogSizeContext.Provider value={size}>
      <DialogPrimitive.Root data-slot="dialog" {...props} />
    </DialogSizeContext.Provider>
  )
}

function DialogTrigger({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />
}

function DialogPortal({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Portal>) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />
}

function DialogClose({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />
}

function DialogOverlay({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Overlay>) {
  return (
    <DialogPrimitive.Overlay
      data-slot="dialog-overlay"
      className={cn(
        // Radix keeps body pointer-events disabled until the exit animation ends, so clicks during it
        // are swallowed. DialogContent uses a short `--dur-fast` exit to keep that window small.
        "fixed inset-0 z-50 bg-black/50 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0",
        className
      )}
      {...props}
    />
  )
}

function DialogContent({
  className,
  overlayClassName,
  children,
  showCloseButton = true,
  position = "center",
  size,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
  showCloseButton?: boolean
  // A step of the width scale above. It overrides the size given on <Dialog>.
  size?: DialogSize
  // Raises the overlay when this dialog is stacked above another open dialog.
  overlayClassName?: string
  // "top" anchors near the top so a dialog that changes height grows downward and its input stays put.
  position?: "center" | "top"
}) {
  const { t } = useTranslation()
  const rootSize = React.useContext(DialogSizeContext)
  const effectiveSize = size ?? rootSize
  return (
    <DialogPortal data-slot="dialog-portal">
      <DialogOverlay className={overlayClassName} />
      <DialogPrimitive.Content
        data-slot="dialog-content"
        className={cn(
          // The edge gutter is set as a width because per-dialog `sm:max-w-*` classes
          // replace the base max-width but only cap the width. 2rem on phones, 4rem from `sm`.
          // Clicks are swallowed until the `--dur-fast` exit animation ends (see DialogOverlay).
          // Height is bounded in dvh, which follows the on-screen keyboard, and the content scrolls.
          "fixed left-[50%] z-50 grid max-h-[calc(100dvh-2rem-env(safe-area-inset-top)-env(safe-area-inset-bottom))] w-[calc(100vw-2rem-env(safe-area-inset-left)-env(safe-area-inset-right))] overflow-y-auto sm:w-[calc(100vw-4rem)] translate-x-[-50%] gap-4 rounded-lg border bg-background p-6 shadow-lg duration-[var(--dur-fast)] outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 sm:max-w-lg [&>[data-slot=dialog-close-anchor]+*]:-mt-4",
          // Keeps every title out from under the close button. A centred phone header pads both sides.
          showCloseButton && "[&_[data-slot=dialog-title]]:pr-6 max-sm:[&_[data-slot=dialog-header]_[data-slot=dialog-title]]:pl-6",
          position === "top" ? "top-[10%] max-h-[calc(90dvh-1rem)] translate-y-0" : "top-[50%] translate-y-[-50%]", // top-pin vs center
          effectiveSize && DIALOG_SIZE_CLASS[effectiveSize],
          className
        )}
        data-size={effectiveSize}
        {...props}
      >
        {showCloseButton && (
          // Zero-height sticky anchor keeps the close button in the corner while the dialog scrolls. It
          // spans the dialog so the button sits right in grid and flex-column dialogs alike. The
          // dialog's sibling selector cancels the gap after it.
          <div data-slot="dialog-close-anchor" className="sticky top-0 z-10 h-0 w-full">
            <DialogPrimitive.Close
              data-slot="dialog-close"
              className="absolute -top-2 -right-2 rounded-xs opacity-70 ring-offset-background transition-opacity hover:opacity-100 focus:ring-2 focus:ring-ring focus:ring-offset-2 focus:outline-hidden disabled:pointer-events-none data-[state=open]:bg-accent data-[state=open]:text-muted-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4"
            >
              <XIcon />
              <span className="sr-only">{t("common.close")}</span>
            </DialogPrimitive.Close>
          </div>
        )}
        {children}
      </DialogPrimitive.Content>
    </DialogPortal>
  )
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-header"
      className={cn("flex flex-col gap-2 text-center sm:text-left", className)}
      {...props}
    />
  )
}

function DialogFooter({
  className,
  showCloseButton = false,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  showCloseButton?: boolean
}) {
  const { t } = useTranslation()
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        "flex flex-col-reverse gap-2 sm:flex-row sm:justify-end",
        className
      )}
      {...props}
    >
      {children}
      {showCloseButton && (
        <DialogPrimitive.Close asChild>
          <Button variant="outline">{t("common.close")}</Button>
        </DialogPrimitive.Close>
      )}
    </div>
  )
}

function DialogTitle({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn("text-lg leading-none font-semibold", className)}
      {...props}
    />
  )
}

function DialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn("text-sm text-muted-foreground", className)}
      {...props}
    />
  )
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
}
