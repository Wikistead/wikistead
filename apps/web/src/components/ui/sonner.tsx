import {
  CircleCheckIcon,
  InfoIcon,
  Loader2Icon,
  OctagonXIcon,
  TriangleAlertIcon,
} from "lucide-react"
// Adapted: this project uses its own ThemeProvider (data-theme) in place of next-themes.
import { useTheme } from "../../app/ThemeProvider"
import { Toaster as Sonner, type ToasterProps } from "sonner"

export const TOAST_CLASSNAMES = {
  // Room on the right for the in-card close button, and a gap between message and action.
  toast: "!gap-3 !pr-10",
  actionButton:
    "!h-7 !shrink-0 !rounded-[var(--radius-md)] !border !border-solid !border-[color-mix(in_oklab,currentColor_35%,transparent)] !bg-transparent !px-2.5 !text-[13px] !font-semibold !text-current hover:!bg-[color-mix(in_oklab,currentColor_10%,transparent)] focus-visible:!outline-2 focus-visible:!outline-offset-2 focus-visible:!outline-[var(--ring)]",
  closeButton:
    "!left-auto !right-2 !top-1/2 !size-6 !-translate-y-1/2 !transform-none !rounded-[var(--radius-md)] !border-0 !bg-transparent !text-current opacity-60 hover:opacity-100 hover:!bg-[color-mix(in_oklab,currentColor_10%,transparent)]",
} as const

const Toaster = ({ ...props }: ToasterProps) => {
  const { theme = "system" } = useTheme()

  return (
    <Sonner
      theme={theme as ToasterProps["theme"]}
      className="toaster group"
      // Bottom-center keeps toasts clear of the bottom-right action buttons. richColors tints by type.
      position="bottom-center"
      closeButton
      richColors
      icons={{
        success: <CircleCheckIcon className="size-4" />,
        info: <InfoIcon className="size-4" />,
        warning: <TriangleAlertIcon className="size-4" />,
        error: <OctagonXIcon className="size-4" />,
        loading: <Loader2Icon className="size-4 animate-spin" />,
      }}
      // Restyle the action and close buttons to sit inside the toast. `!` is needed because Sonner's
      // own selectors outrank a single utility class.
      toastOptions={{ classNames: TOAST_CLASSNAMES }}
      style={
        {
          // This project's tokens. shadcn's --popover* are undefined here.
          "--normal-bg": "var(--panel)",
          "--normal-text": "var(--fg)",
          "--normal-border": "var(--border)",
          "--border-radius": "var(--radius)",
        } as React.CSSProperties
      }
      {...props}
    />
  )
}

export { Toaster }
