import type { ReactNode } from "react";
import { TriangleAlert, Info, X } from "lucide-react";

// The notice box: a tinted panel with a leading icon and heading/body, the same shape as the editor's
// callout (callout-icons.css). `kind` is required so a missing kind is a type error and cannot
// silently fall back to the accent colour.
export type NoticeBandKind = "danger" | "info";

const ICON: Record<NoticeBandKind, typeof TriangleAlert> = { danger: TriangleAlert, info: Info };
// color-mix stays inline, matching how the call sites read the token.
const TINT: Record<NoticeBandKind, string> = {
  danger: "color-mix(in srgb, var(--danger) 12%, var(--panel-2))",
  info: "color-mix(in srgb, var(--accent) 10%, var(--panel-2))",
};
const BORDER: Record<NoticeBandKind, string> = {
  danger: "color-mix(in srgb, var(--danger) 40%, var(--border))",
  info: "var(--border)",
};
// Text on the tint uses the darker-in-light / lighter-in-dark --state-*-fg tokens: the raw --danger /
// --accent drop to about 3.8:1 on their own tint. The body uses the same token as the heading,
// differentiated by weight only.
const TINT_FG: Record<NoticeBandKind, string> = { danger: "var(--state-danger-fg)", info: "var(--state-info-fg)" };

export function NoticeBand({
  kind,
  title,
  children,
  testId,
  role,
  className,
  onDismiss,
  dismissLabel,
  id,
}: {
  kind: NoticeBandKind;
  title: ReactNode;
  children: ReactNode;
  testId?: string;
  /** "alert" for something the user must act on now, "status" for standing information. */
  role?: "alert" | "status";
  className?: string;
  /** Adds a close button when present. Without it the band cannot be dismissed. */
  onDismiss?: () => void;
  /** Required with `onDismiss`, since an icon-only button needs a name. */
  dismissLabel?: string;
  /** Set this to the id an input's `aria-describedby` should reference while this band is on screen. */
  id?: string;
}) {
  const Icon = ICON[kind];
  return (
    <div
      id={id}
      className={`flex items-start gap-2.5 rounded-lg border px-3.5 py-3 ${className ?? ""}`}
      style={{ backgroundColor: TINT[kind], borderColor: BORDER[kind] }}
      data-testid={testId}
      data-notice-kind={kind}
      role={role}
    >
      <Icon aria-hidden className="mt-0.5 h-4 w-4 shrink-0" style={{ color: TINT_FG[kind] }} />
      <div className="min-w-0 flex-1">
        <div className="text-sm font-semibold" style={{ color: TINT_FG[kind] }}>{title}</div>
        <div className="mt-0.5 text-xs" style={{ color: TINT_FG[kind] }}>{children}</div>
      </div>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          aria-label={dismissLabel}
          data-testid={testId ? `${testId}-dismiss` : undefined}
          className="shrink-0 rounded p-0.5 text-fg-dim hover:bg-black/5 dark:hover:bg-white/10"
        >
          <X aria-hidden className="h-4 w-4" />
        </button>
      )}
    </div>
  );
}
