import { toast } from "sonner";
import { Toaster } from "../components/ui/sonner";

// App-wide toasts on Sonner. Mount <Toasts/> once at the app root and call `notify` with translated
// strings.
//
// When to toast:
//   - success: only for an outcome not visible in place, or one that offers undo.
//   - error: a failure with no inline place to show it.
//   - info: a neutral notice of the same off-screen kind.

/** A toast button such as "Undo". Clicking it also dismisses the toast. */
export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface NotifyOptions {
  /** secondary line under the title */
  description?: string;
  /** an undo-style action button */
  action?: ToastAction;
  /** override the default auto-dismiss (ms). Give an undo toast enough time to be pressed */
  duration?: number;
  /** passing the same id again updates that toast in place instead of stacking a new one */
  id?: string;
}

// Returns undefined without options so `notify.success(msg)` passes Sonner one argument.
function toSonner(opts?: NotifyOptions) {
  if (!opts) return undefined;
  const { action, ...rest } = opts;
  return action ? { ...rest, action: { label: action.label, onClick: () => action.onClick() } } : rest;
}

function fire(fn: (title: string, o?: ReturnType<typeof toSonner>) => string | number, title: string, opts?: NotifyOptions) {
  const o = toSonner(opts);
  return o ? fn(title, o) : fn(title);
}

export const notify = {
  success: (title: string, opts?: NotifyOptions) => fire(toast.success, title, opts),
  error: (title: string, opts?: NotifyOptions) => fire(toast.error, title, opts),
  info: (title: string, opts?: NotifyOptions) => fire(toast, title, opts),
  // For an ongoing state (an event uses a plain toast): stays until dismissed. Reusing `id` updates it in place.
  // Warning-typed so richColors makes it stand out.
  persistent: (id: string, title: string, description?: string) =>
    toast.warning(title, { id, duration: Infinity, description }),
  dismiss: (id: string) => toast.dismiss(id),
};

export function Toasts() {
  // bottom-center keeps toasts clear of the bottom-right action buttons.
  return <Toaster position="bottom-center" />;
}
