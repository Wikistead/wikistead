import type React from "react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Select as SelectRoot, SelectTrigger, SelectValue, SelectContent, SelectItem } from "../components/ui/select";
import { useControlScale } from "./FormRow";
import { placeBeside } from "./panel-placement";
import { HINT_PANEL, HINT_PANEL_W, HINT_PANEL_ANIM, HINT_OPEN_DELAY_MS, HINT_CLOSE_GRACE_MS } from "./hint-panel";
import { useHintPresence } from "./use-hint-presence";

export interface SelectOption {
  value: string;
  label: string;
  /**
   * What choosing this option would grant, shown in a floating panel beside the list when the option is
   * hovered or highlighted. It is not printed under every label.
   */
  hint?: React.ReactNode;
  /**
   * An unselectable placeholder such as "choose a role". Destructive actions (revoking a grant) belong
   * in the row's ⋯ menu instead.
   */
  disabled?: boolean;
}

// DS select over shadcn/Radix Select. Keeps the trigger testid plus per-option testids
// (`${testId}-${value}`).
//
// Radix treats `value=""` as "no value", so map it to a sentinel and back.
const EMPTY_SENTINEL = "__wks-select-empty__";

export function Select({
  value, onChange, options, ariaLabel, disabled, testId, size, id, "aria-describedby": describedBy,
}: {
  value: string;
  onChange: (value: string) => void;
  options: SelectOption[];
  ariaLabel?: string;
  disabled?: boolean;
  testId?: string;
  size?: "sm" | "md";
  /** For a `<label htmlFor>` (SettingsField passes it, with the hint's id in `aria-describedby`). */
  id?: string;
  "aria-describedby"?: string;
}) {
  // Without `size`, use the FormRow's scale, or `md` outside one.
  const scale = useControlScale(size, "md");
  // Use the enclosing dialog as the collision boundary so a long option list stays inside the dialog.
  // Outside a dialog, Radix's viewport rule applies.
  const trigger = useRef<HTMLButtonElement>(null);
  const [boundary, setBoundary] = useState<Element | null>(null);
  // The option whose hint is shown. Radix moves `data-highlighted` (focus stays put) for keyboard
  // navigation, so the highlight is what is watched.
  //
  // The panel is portalled to the body: the list box clips its overflow, and a Radix Tooltip does not
  // show inside the select's modal layer. Only the described option is React state. The position is
  // written directly to the element, because re-rendering the list resets Radix's keyboard highlight.
  const [hint, setHint] = useState<{ node: React.ReactNode } | null>(null);
  // The panel stays mounted for its exit animation, so keep the last content to avoid an empty box.
  const hintPresence = useHintPresence(hint !== null);
  const hintShown = useRef<React.ReactNode>(null);
  if (hint) hintShown.current = hint.node;
  // The rendered panel, so placement can use its real height.
  const panelRef = useRef<HTMLDivElement | null>(null);
  // The panel position, kept across the render that mounts it so it never paints at 0,0.
  const pending = useRef<{ top: number; left: number } | null>(null);
  const [open, setOpen] = useState(false);
  // The live value, for the delayed reveal below.
  const openRef = useRef(false);
  openRef.current = open;
  // The trigger shows the same panel when closed. Placement takes two rects because an option's panel
  // sits beside the list but level with its row. For the trigger both are the trigger.
  const anchors = useRef<{ beside: DOMRect; align: DOMRect } | null>(null);
  const place = (beside: DOMRect, align: DOMRect) => {
    anchors.current = { beside, align };
    // Placement uses the shared `panel-placement` rule. The first pass uses the row height as a floor;
    // later passes use the measured panel height.
    const panel = { width: 220, height: panelRef.current?.offsetHeight ?? align.height };
    const { top, left } = placeBeside(beside, align, panel);
    pending.current = { top, left };
    if (panelRef.current) {
      panelRef.current.style.top = `${top}px`;
      panelRef.current.style.left = `${left}px`;
    }
  };
  const selected = options.find((o) => o.value === value);
  // Listens to pointer movement, not only enter: after choosing, the list closes under a pointer that
  // never left the trigger. `triggerKey` is the value currently described, kept in a ref to avoid
  // re-rendering on every move, and keyed by value so a changed value updates the panel.
  const triggerKey = useRef<string | null>(null);
  // Same open delay as tooltips, only for the first appearance.
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const revealSelected = () => {
    if (open || disabled || !selected?.hint) return;
    const r = trigger.current?.getBoundingClientRect();
    if (!r) return;
    place(r, r);
    if (triggerKey.current === value) return; // already describing this one
    if (openTimer.current) return; // already waiting for this one
    openTimer.current = setTimeout(() => {
      openTimer.current = null;
      // Read `open` from a ref: the closure captured `open` as false, so after the list opened this
      // would replace the highlighted option's panel with the trigger's.
      if (openRef.current || disabled || !selected?.hint) return;
      triggerKey.current = value;
      setHint({ node: selected.hint });
    }, HINT_OPEN_DELAY_MS);
    // Re-entering during the grace period cancels the queued close.
    if (closeTimer.current) { clearTimeout(closeTimer.current); closeTimer.current = null; }
  };
  // The panel is held for `HINT_CLOSE_GRACE_MS` after the pointer leaves. Opening or closing the list,
  // or disabling the control, clears it at once, as `tooltip-host` does for scroll and Escape.
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearTriggerHint = (grace = false) => {
    if (openTimer.current) { clearTimeout(openTimer.current); openTimer.current = null; }
    if (closeTimer.current) { clearTimeout(closeTimer.current); closeTimer.current = null; }
    if (!grace) { triggerKey.current = null; setHint(null); return; }
    closeTimer.current = setTimeout(() => {
      closeTimer.current = null;
      triggerKey.current = null;
      setHint(null);
    }, HINT_CLOSE_GRACE_MS);
  };
  useEffect(() => {
    if (!open) { clearTriggerHint(); return; }
    // Cancel a trigger hint queued behind the open delay, or it would replace the highlighted option.
    if (openTimer.current) { clearTimeout(openTimer.current); openTimer.current = null; }
    triggerKey.current = null; // the open list owns the panel from here
    // The list mounts after open and only one is open, so find it in the document. The panel's render
    // mutates the body, so observe attributes only and skip identical reads.
    let key = "";
    const read = () => {
      const box = document.querySelector<HTMLElement>("[data-slot=select-content]");
      // Keyboard navigation moves `data-highlighted` and the pointer does not always set it (e.g. inside a
      // dialog), so hover is read directly too.
      const item = box?.querySelector<HTMLElement>("[data-highlighted]") ?? box?.querySelector<HTMLElement>("[role=option]:hover");
      const o = item ? options.find((x) => x.value === (item.dataset.optionValue ?? "")) : undefined;
      if (!box || !item || !o?.hint) { if (key !== "") { key = ""; setHint(null); } return; }
      // Beside the list, level with the option's row, using the shared rule. Position first so the
      // element is in place when it mounts.
      place(box.getBoundingClientRect(), item.getBoundingClientRect());
      if (o.value === key) return; // same option: moving it was enough
      key = o.value;
      setHint({ node: o.hint });
    };
    read();
    // The list mounts after open, so wait a frame for it.
    const frame = requestAnimationFrame(read);
    const obs = new MutationObserver(read);
    obs.observe(document.body, { attributes: true, subtree: true, attributeFilter: ["data-highlighted"] });
    // Hover changes no attribute, so watch pointer movement over the open list.
    window.addEventListener("pointermove", read, true);
    return () => { cancelAnimationFrame(frame); obs.disconnect(); window.removeEventListener("pointermove", read, true); };
  }, [open, options]);
  return (
    <SelectRoot
      value={value === "" ? EMPTY_SENTINEL : value}
      onValueChange={(v) => { if (v != null) onChange(v === EMPTY_SENTINEL ? "" : v); }}
      disabled={disabled}
      // Read on open: the trigger may mount before its dialog exists.
      onOpenChange={(isOpen) => { setOpen(isOpen); if (isOpen) setBoundary(trigger.current?.closest("[role=dialog]") ?? null); }}
    >
      <SelectTrigger
        ref={trigger}
        size={scale === "sm" ? "sm" : "default"}
        id={id}
        aria-label={ariaLabel}
        aria-describedby={describedBy}
        data-testid={testId}
        onPointerEnter={revealSelected}
        onPointerMove={revealSelected}
        // Only when closed: while open the watcher owns the panel, and clearing here would blank it as
        // the pointer moves onto the list.
        onPointerLeave={() => { if (!open) clearTriggerHint(true); }}
      >
        {/* Show the label. Radix's clone of the selected item may carry hidden hint text. */}
        <SelectValue>{options.find((o) => o.value === value)?.label ?? undefined}</SelectValue>
      </SelectTrigger>
      <SelectContent collisionBoundary={boundary ?? undefined} collisionPadding={8}>
        {options.map((o) => (
          <SelectItem
            key={o.value}
            value={o.value === "" ? EMPTY_SENTINEL : o.value}
            data-testid={testId ? `${testId}-${o.value}` : undefined}
            // Read by the highlight watcher. The Radix value carries the empty sentinel instead.
            data-option-value={o.value}
            disabled={o.disabled}
          >
            {o.label}
          </SelectItem>
        ))}
      </SelectContent>
      {/* Kept mounted through its exit animation. `hintShown` holds the last content meanwhile. */}

      {hintPresence.present && hintShown.current && createPortal(
        <div
          role="tooltip"
          data-state={hintPresence.state}
          data-testid={testId ? `${testId}-hint` : "select-hint"}
          className={`pointer-events-none fixed z-[60] text-sm ${HINT_PANEL_W} ${HINT_PANEL} ${HINT_PANEL_ANIM}`}
          ref={(el) => {
            panelRef.current = el;
            // Place a fresh panel before paint so it does not flash at the top-left corner.
            if (el && pending.current) { el.style.top = `${pending.current.top}px`; el.style.left = `${pending.current.left}px`; }
            // Place it again with its measured height. Unlike the open list, a panel from the closed
            // trigger gets no further events to correct itself.
            if (el && anchors.current) place(anchors.current.beside, anchors.current.align);
          }}
        >
          {hintShown.current}
        </div>,
        document.body,
      )}
    </SelectRoot>
  );
}
