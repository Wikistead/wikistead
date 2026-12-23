import type { ReactNode } from "react";

// Floating-toolbar toggle (vim, TOC). State is shown by fill as well as colour (WCAG 1.4.1):
//   pressed   = filled (accent background tint, border and icon/text)
//   unpressed = ghost (transparent, hover panel)
// `aria-pressed` exposes the state.
export function ToggleButton({ pressed, onToggle, icon, label, testId, text, badge, disabled }: {
  pressed: boolean;
  onToggle: () => void;
  icon: ReactNode;
  label: string;       // tooltip + aria-label
  testId: string;
  text?: string;       // visible label (e.g. "Vim"). Without it, an icon-only round button
  badge?: ReactNode;
  disabled?: boolean;  // inert (e.g. vim on a coarse pointer), and the label says why
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      aria-label={label}
      data-tip={label}
      data-testid={testId}
      data-active={pressed || undefined}
      disabled={disabled}
      onClick={onToggle}
      className={`pointer-events-auto relative inline-flex h-9 items-center justify-center gap-2 rounded-full border text-xs font-medium shadow-md transition-colors duration-[120ms] ease-[cubic-bezier(0.2,0,0,1)] disabled:cursor-default disabled:opacity-50 ${
        text ? "px-3.5" : "w-9"
      } ${
        // Both states keep the toolbar's opaque panel so the label stays readable; pressed adds an
        // accent tint and border on top.
        pressed
          ? "border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_24%,color-mix(in_srgb,var(--panel)_82%,transparent))] text-[var(--accent)]"
          : "border-transparent bg-[color-mix(in_srgb,var(--panel)_82%,transparent)] text-foreground hover:bg-panel-2"
      }`}
    >
      {icon}
      {text && <span>{text}</span>}
      {badge}
    </button>
  );
}
