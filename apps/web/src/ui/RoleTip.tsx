import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Tooltip } from "../components/ui/tooltip";
import { effectiveCaps } from "../settings/role-nouns";
import { graced } from "./use-hint-presence";

// A role name with a tooltip listing what it lets someone do.
//
// Uses the React tooltip, because the delegated `data-tip` one renders a single line of text.
// The tooltip is controlled so a tap toggles it: touch has no hover or focus, and an uncontrolled
// trigger closes itself on pointerdown.
export function RoleTip({
  children, builtinCapability, roleCapabilities, origin, scope, testId, as = "badge",
}: {
  children: React.ReactNode;
  /** The wire capability a built-in row holds (its closure is looked up). */
  builtinCapability?: string | null;
  /** A custom role's capability list. */
  roleCapabilities?: readonly string[] | null;
  /** Role-derived vs individual grant (not built-in vs custom). */
  origin: "role" | "grant";
  /** Where the name is drawn. A badge has its own focus stop and tap toggle. A control wraps a Select and
   * lets it own both. Options inside an open Select use `ui/Select`'s floating panel with `RoleCaps`.
   */
  as?: "badge" | "control";
  /** Which capability table to use. A space row holds a composite role and a page row a single
   *  relation, and they grant different things (a page `edit` grant cannot comment). */
  scope?: "space" | "page" | "tenant";
  testId?: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const closing = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (closing.current) clearTimeout(closing.current); }, []);
  const anchor = useRef<HTMLSpanElement>(null);
  // A row whose role is changed in place wraps a Select. The Select owns focus and click, so choosing a
  // role stays one step with one tab stop.
  const control = as === "control";
  const caps = effectiveCaps({ builtinCapability, roleCapabilities, scope });
  const label = t("roleTip.label", { caps: caps.map((c) => t(`adminRoles.cap.${c}`, c)).join(", ") });
  // Options do not use this tooltip: a Radix tooltip opened inside an open Select never appears (the
  // select is a modal layer). `ui/Select` shows its own panel keyed off `data-highlighted`.
  return (
    <Tooltip
      open={open}
      // Controlled, so TooltipRoot's close grace does not apply. `graced` adds the same delay and
      // cancels it if the pointer returns.
      onOpenChange={graced(setOpen, closing)}
      // The app's ordinary tooltip animation. Raised to the right, like `ui/Select`'s panel, with the
      // same width (RoleCaps below).
      side="right"
      align="start"
      content={<RoleCaps origin={origin} scope={scope} builtinCapability={builtinCapability} roleCapabilities={roleCapabilities} testId={testId} />}
    >
      {/* A span with role="button", tabIndex and onKeyDown, avoiding a nested <button> in a row that
          already has actions. The click handler makes it work on touch. */}

      <span
        ref={anchor}
        role={control ? undefined : "button"}
        tabIndex={control ? undefined : 0}
        // Badges only. A control keeps the Select's own name, and Radix links the tooltip as the
        // description.
        aria-label={control ? undefined : label}
        data-testid={testId}
        data-origin={origin}
        // Not on a control, where the click opens the Select.
        onClick={control ? undefined : () => setOpen((o) => !o)}
        onKeyDown={control ? undefined : (e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setOpen((o) => !o);
          }
        }}
        className={control
          // Role-derived rows use the accent border, while individual grants stay neutral.
          ? "inline-flex items-center data-[origin=role]:[&_button]:border-[var(--accent)] data-[origin=role]:[&_button]:text-[var(--accent)]"
          : "inline-flex cursor-help items-center outline-none focus-visible:ring-2 focus-visible:ring-ring"}
      >
        {children}
      </span>
    </Tooltip>
  );
}

/**
 * The panel: a heading saying where the capabilities come from, then one capability per line. Shared
 * by the badge tooltip and the Select option hint.
 */
export function RoleCaps({
  builtinCapability, roleCapabilities, origin, scope, testId,
}: {
  builtinCapability?: string | null;
  roleCapabilities?: readonly string[] | null;
  origin: "role" | "grant";
  scope?: "space" | "page" | "tenant";
  testId?: string;
}) {
  const { t } = useTranslation();
  const caps = effectiveCaps({ builtinCapability, roleCapabilities, scope });
  return (
    // Text size follows the settings body. Without it the panel inherits 16px from <body>.
    // `data-role-panel` lets tests find every role panel.
    // No width here: the host panel sets it (`HINT_PANEL_W`), and setting it twice would overflow by
    // the padding and border. The tooltip-hosted copy sizes to its content.
    <div data-role-panel className="w-full text-sm" data-testid={testId ? `${testId}-content` : undefined}>
      <span className="block text-[length:var(--text-xs)] font-medium">
        {origin === "grant" ? t("roleTip.individual") : t("roleTip.role")}
      </span>
      <ul className="m-0 mt-1 list-none p-0">
        {caps.map((c) => (
          <li key={c} className="text-[length:var(--text-xs)]">{t(`adminRoles.cap.${c}`, c)}</li>
        ))}
      </ul>
    </div>
  );
}
