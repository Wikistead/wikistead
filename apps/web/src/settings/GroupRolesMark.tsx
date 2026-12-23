import type React from "react";
import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { ChevronRight, Users } from "lucide-react";
import { RoleCaps } from "../ui/RoleTip";
import { placeBelow, placeBeside, type At } from "../ui/panel-placement";
import { HINT_PANEL, HINT_PANEL_W, HINT_PANEL_ANIM, HINT_OPEN_DELAY_MS, HINT_CLOSE_GRACE_MS } from "../ui/hint-panel";
import { useHintPresence } from "../ui/use-hint-presence";
import { roleDisplayName, TENANT_TIER_CAPS } from "./role-nouns";
import type { GroupConferredRole } from "./tenant-role-rows";

/** What a conferred role allows. Tenant tiers depend on the tenant's member defaults, so the caller
 *  passes in the resolved tier capabilities. */
type TierCaps = { member?: readonly string[] };
const capsOf = (g: GroupConferredRole, tierCaps: TierCaps): readonly string[] | null =>
  g.builtin ? (g.builtin === "admin" ? TENANT_TIER_CAPS.admin : tierCaps.member ?? null) : g.capabilities ?? null;

// The roles a member's groups confer, as one counting mark with a hover list. Role names open the
// capability panel, so the list must accept the pointer (no `pointer-events-none`). Both panels are kept
// on screen via `panel-placement`.

/** Placement plus whether it has been measured. The first pass places from a zero size, so the panel stays
 *  transparent until a measured pass. Repeated measuring converges. */
function useSettledAt(): [At | null, boolean, (next: At, measured: boolean) => void] {
  const [at, setAt] = useState<At | null>(null);
  const [measured, setMeasured] = useState(false);
  const put = (next: At, didMeasure: boolean) => {
    setAt((prev) => (prev && prev.top === next.top && prev.left === next.left ? prev : next));
    if (didMeasure) setMeasured(true);
  };
  return [at, measured, put];
}

export function GroupRolesMark({ roles, tierCaps }: { roles: readonly GroupConferredRole[]; tierCaps: TierCaps }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [at, measured, setAt] = useSettledAt();
  // Stays mounted through its exit animation, like the Radix tooltips.
  const presence = useHintPresence(open);
  // The role@group whose capability panel is open. One value, so two panels cannot stack.
  const [openRole, setOpenRole] = useState<string | null>(null);
  const anchor = useRef<HTMLSpanElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  // One close timer for the whole chain, so crossing the small gap between mark, list and role name
  // does not close the panel.
  const closing = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The shared hover delay, cancelled if the pointer leaves first and skipped when already open.
  // Declared above the early return because it is a hook.
  const opening = useRef<ReturnType<typeof setTimeout> | null>(null);

  if (roles.length === 0) return null;

  const show = () => {
    if (closing.current) { clearTimeout(closing.current); closing.current = null; }
    if (open) { place(); return; }
    if (opening.current) return;
    opening.current = setTimeout(() => {
      opening.current = null;
      place();
      setOpen(true);
    }, HINT_OPEN_DELAY_MS);
  };
  const cancelOpen = () => {
    if (opening.current) { clearTimeout(opening.current); opening.current = null; }
  };
  /** Uses `offsetWidth`/`offsetHeight`, since `getBoundingClientRect()` is affected by the entrance animation:
   *  it scales from 95%, and a client rect taken mid-animation is too small to clamp against. */
  const place = () => {
    const r = anchor.current?.getBoundingClientRect();
    if (!r) return;
    const box = panel.current;
    setAt(placeBelow(r, { width: box?.offsetWidth ?? 0, height: box?.offsetHeight ?? 0 }), !!box);
  };
  // Re-place once the panel exists and can be measured.
  useLayoutEffect(() => { if (open) place(); }, [open, at, roles.length]);
  const hide = () => {
    cancelOpen();
    if (closing.current) clearTimeout(closing.current);
    closing.current = setTimeout(() => { setOpen(false); setOpenRole(null); }, HINT_CLOSE_GRACE_MS);
  };

  return (
    <>
      <span
        ref={anchor}
        role="button"
        tabIndex={0}
        data-testid="group-roles-mark"
        aria-label={t("members.groupRolesMark", { count: roles.length })}
        className="ml-2 inline-flex cursor-help items-center gap-1 rounded border border-[var(--accent)] px-1 text-[length:var(--text-xs)] text-[var(--accent)] outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onPointerEnter={show}
        onPointerLeave={hide}
        onFocus={show}
        onBlur={hide}
        // Touch has no hover, so a tap toggles immediately, without the hover delay.
        onClick={() => { cancelOpen(); place(); setOpen((o) => !o); }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            cancelOpen();
            place();
            setOpen((o) => !o);
          }
        }}
      >
        <Users size={12} aria-hidden />
        {roles.length}
      </span>
      {presence.present && at && createPortal(
        <div
          // An object ref: a callback ref reattaches after the child's layout effect, so
          // `RoleNameWithCaps` would measure against null.
          ref={panel}
          role="tooltip"
          data-role-panel
          data-state={presence.state}
          data-testid="group-roles-list"
          className={`fixed z-[60] w-max max-w-[320px] ${HINT_PANEL} ${measured ? HINT_PANEL_ANIM : "opacity-0"}`}
          style={{ top: at.top, left: at.left }}
          onPointerEnter={show}
          onPointerLeave={hide}
        >
          <span className="block text-[length:var(--text-xs)] font-medium">{t("members.groupRolesTitle")}</span>
          <ul className="m-0 mt-1 list-none p-0">
            {roles.map((g) => (
              <li key={`${g.role}@${g.group}`} className="flex items-baseline gap-2 text-[length:var(--text-xs)]">
                <span className="text-fg-dim">{g.group}</span>
                <RoleNameWithCaps
                  role={g}
                  caps={capsOf(g, tierCaps)}
                  list={panel}
                  open={openRole === `${g.role}@${g.group}`}
                  onOpen={() => setOpenRole(`${g.role}@${g.group}`)}
                  onClose={() => setOpenRole((cur) => (cur === `${g.role}@${g.group}` ? null : cur))}
                />
              </li>
            ))}
          </ul>
        </div>,
        document.body,
      )}
    </>
  );
}

/** A role name in the list, with the shared capability panel on hover. The panel is placed beside the
 *  list, level with the name, so it does not cover the other roles. The chevron hints that it exists. */
function RoleNameWithCaps({ role, caps, list, open, onOpen, onClose }: {
  role: GroupConferredRole;
  caps: readonly string[] | null;
  list: React.RefObject<HTMLDivElement | null>;
  /** Whether this name's panel is the open one. The list owns this. */
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [at, measured, setAt] = useSettledAt();
  const presence = useHintPresence(open);
  const ref = useRef<HTMLSpanElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  // Measures only: it runs on every render, and opening here would reopen a panel that is animating out.
  const place = () => {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    // Layout box instead of client rect, for the same reason as the list's `place`.
    const box = panel.current;
    setAt(placeBeside(list.current?.getBoundingClientRect() ?? r, r, { width: 220, height: box?.offsetHeight ?? 0 }), !!box);
  };
  useLayoutEffect(() => { if (open) place(); }, [open, at]);
  return (
    <>
      <span
        ref={ref}
        tabIndex={0}
        data-testid="group-role-name"
        className="inline-flex cursor-help items-center gap-0.5 font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onPointerEnter={onOpen}
        onPointerLeave={onClose}
        onFocus={onOpen}
        onBlur={onClose}
      >
        {roleDisplayName(role.builtin ? { builtin: role.builtin } : { custom: role.role }, t)}
        <ChevronRight size={11} aria-hidden className="text-fg-dim" />
      </span>
      {presence.present && at && createPortal(
        <div
          // Object ref, for the same reason as the list's.
          ref={panel}
          role="tooltip"
          data-state={presence.state}
          data-testid="group-role-caps"
          className={`pointer-events-none fixed z-[70] ${HINT_PANEL_W} ${HINT_PANEL} ${measured ? HINT_PANEL_ANIM : "opacity-0"}`}
          style={{ top: at.top, left: at.left }}
        >
          <RoleCaps origin="role" scope="tenant" roleCapabilities={caps} />
        </div>,
        document.body,
      )}
    </>
  );
}
